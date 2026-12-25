import type { DatabaseSync } from 'node:sqlite'
import { DATA_DIR } from '../../../db.js'
import { t } from '../../../i18n.js'
import { encryptText, isEncrypted, readSecret } from '../../../secrets/crypto.js'
import { loadKey } from '../../../secrets/key.js'
import {
  DEFAULT_TABLE,
  REMOTE_MAX_BYTES,
  normalizeConfig,
  type RemoteConfig,
  type RemoteRow,
  type RemoteType,
} from '../domain/core.js'
import type { BackupRemoteStoragePort } from '../domain/repositories.js'

export { DEFAULT_TABLE, REMOTE_MAX_BYTES, normalizeConfig }
export type { RemoteConfig, RemoteRow, RemoteType }

const KEY = 'backup.remote'

function getSetting(db: DatabaseSync, key: string): string | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value?: string } | undefined
  return row?.value ?? null
}

function setSetting(db: DatabaseSync, key: string, value: string): void {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
}

function deleteSetting(db: DatabaseSync, key: string): void {
  db.prepare('DELETE FROM settings WHERE key = ?').run(key)
}

export function loadRemoteConfig(db: DatabaseSync): RemoteConfig | null {
  const raw = getSetting(db, KEY)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as RemoteConfig
    const key = loadKey(DATA_DIR)
    return { ...parsed, password: readSecret(parsed.password ?? '', key) }
  } catch {
    return null
  }
}

export function saveRemoteConfig(db: DatabaseSync, input: Partial<RemoteConfig>): RemoteConfig {
  const prev = loadRemoteConfig(db)
  const cfg = normalizeConfig({ ...input, password: input.password || prev?.password || '' })
  if (!cfg.password) throw new Error(t('密码不能为空'))
  const key = loadKey(DATA_DIR)
  setSetting(db, KEY, JSON.stringify({ ...cfg, password: isEncrypted(cfg.password) ? cfg.password : encryptText(cfg.password, key) }))
  return cfg
}

export function clearRemoteConfig(db: DatabaseSync): void {
  deleteSetting(db, KEY)
}

type Conn = {
  query: (sql: string, params?: unknown[]) => Promise<any>
  close: () => Promise<void>
}

async function connect(cfg: RemoteConfig): Promise<Conn> {
  if (cfg.type === 'postgres') {
    let pg: any
    try {
      pg = await import('pg')
    } catch {
      throw new Error(t('缺少 pg 驱动（pnpm add pg）'))
    }
    const client = new pg.Client({ host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password, database: cfg.database, connectionTimeoutMillis: 8000 })
    await client.connect()
    return {
      query: async (sql, params) => (await client.query(sql, params as any[])).rows,
      close: async () => { await client.end() },
    }
  }
  let mysql: any
  try {
    mysql = await import('mysql2/promise')
  } catch {
    throw new Error(t('缺少 mysql2 驱动（pnpm add mysql2）'))
  }
  const conn = await mysql.createConnection({
    host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password, database: cfg.database,
    connectTimeout: 8000, supportBigNumbers: true,
  })
  return {
    query: async (sql, params) => { const [rows] = await conn.query(sql, params ?? []); return rows },
    close: async () => { await conn.end() },
  }
}

async function withConn<T>(cfg: RemoteConfig, fn: (c: Conn) => Promise<T>): Promise<T> {
  const c = await connect(cfg)
  try {
    return await fn(c)
  } finally {
    try { await c.close() } catch { /* ignore */ }
  }
}

export async function testConnection(cfg: RemoteConfig): Promise<{ ok: true; version: string }> {
  return withConn(cfg, async (c) => {
    const rows = await c.query(cfg.type === 'postgres' ? 'SELECT version() AS v' : 'SELECT VERSION() AS v')
    const v = Array.isArray(rows) ? (rows[0]?.v ?? rows[0]?.VERSION ?? '') : ''
    return { ok: true as const, version: String(v).slice(0, 120) }
  })
}

const BLOB_TYPE = { mysql: 'LONGBLOB', postgres: 'BYTEA' } as const
const ID_TYPE = { mysql: 'VARCHAR(36)', postgres: 'VARCHAR(36)' } as const

export async function ensureTable(cfg: RemoteConfig): Promise<void> {
  const tbl = cfg.table
  await withConn(cfg, async (c) => {
    await c.query(
      'CREATE TABLE IF NOT EXISTS ' + tbl + ' (' +
        'id ' + ID_TYPE[cfg.type] + ' PRIMARY KEY, ' +
        'instance_id VARCHAR(36) NOT NULL, ' +
        'filename VARCHAR(128) NOT NULL, ' +
        'created_at VARCHAR(32) NOT NULL, ' +
        'size BIGINT NOT NULL, ' +
        'sha256 CHAR(64) NOT NULL, ' +
        'payload ' + BLOB_TYPE[cfg.type] + ' NOT NULL)',
    )
  })
}

export async function upload(cfg: RemoteConfig, row: { id: string; instanceId: string; filename: string; createdAt: string; sha256: string; data: Buffer }): Promise<void> {
  const limit = REMOTE_MAX_BYTES()
  if (row.data.length > limit) {
    throw new Error(t('备份包超过远端单行上限（{mb} MB），请改用本地备份或对象存储', { mb: Math.round(limit / (1024 * 1024)) }))
  }
  await ensureTable(cfg)
  await withConn(cfg, async (c) => {
    const ph = cfg.type === 'postgres' ? ['$1', '$2', '$3', '$4', '$5', '$6', '$7'] : ['?', '?', '?', '?', '?', '?', '?']
    await c.query(
      'INSERT INTO ' + cfg.table + ' (id, instance_id, filename, created_at, size, sha256, payload) VALUES (' + ph.join(', ') + ')',
      [row.id, row.instanceId, row.filename, row.createdAt, row.data.length, row.sha256, row.data],
    )
    const back = await c.query(
      'SELECT size, sha256, OCTET_LENGTH(payload) AS actual_size FROM ' + cfg.table + ' WHERE id = ' + (cfg.type === 'postgres' ? '$1' : '?'),
      [row.id],
    )
    const got = Array.isArray(back) ? back[0] : undefined
    if (
      !got ||
      Number(got.size) !== row.data.length ||
      Number(got.actual_size) !== row.data.length ||
      String(got.sha256) !== row.sha256
    ) {
      throw new Error(t('远端回读校验失败（大小或 sha256 不一致）'))
    }
  })
}

export async function listRows(cfg: RemoteConfig, instanceId?: string): Promise<RemoteRow[]> {
  return withConn(cfg, async (c) => {
    const sql = instanceId
      ? 'SELECT id, filename, created_at, size, sha256 FROM ' + cfg.table + ' WHERE instance_id = ' + (cfg.type === 'postgres' ? '$1' : '?') + ' ORDER BY created_at DESC'
      : 'SELECT id, filename, created_at, size, sha256 FROM ' + cfg.table + ' ORDER BY created_at DESC'
    const rows = await c.query(sql, instanceId ? [instanceId] : [])
    return (Array.isArray(rows) ? rows : []).map((r: any) => ({
      id: String(r.id),
      filename: String(r.filename),
      created_at: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
      size: Number(r.size),
      sha256: String(r.sha256),
    }))
  })
}

export async function fetchRow(cfg: RemoteConfig, id: string): Promise<{ filename: string; data: Buffer } | null> {
  return withConn(cfg, async (c) => {
    const rows = await c.query('SELECT filename, payload FROM ' + cfg.table + ' WHERE id = ' + (cfg.type === 'postgres' ? '$1' : '?'), [id])
    const r = Array.isArray(rows) ? rows[0] : undefined
    if (!r) return null
    return { filename: String(r.filename), data: Buffer.from(r.payload) }
  })
}

export async function deleteRow(cfg: RemoteConfig, id: string): Promise<void> {
  await withConn(cfg, async (c) => {
    await c.query('DELETE FROM ' + cfg.table + ' WHERE id = ' + (cfg.type === 'postgres' ? '$1' : '?'), [id])
  })
}

export async function pruneRows(cfg: RemoteConfig, keep = 14, instanceId?: string): Promise<number> {
  const rows = await listRows(cfg, instanceId)
  const expired = rows.slice(keep)
  for (const r of expired) await deleteRow(cfg, r.id)
  return expired.length
}

export class RemoteBackupStorageAdapter implements BackupRemoteStoragePort {
  constructor(private readonly db: DatabaseSync) {}

  loadConfig(): RemoteConfig | null { return loadRemoteConfig(this.db) }
  saveConfig(input: Partial<RemoteConfig>): RemoteConfig { return saveRemoteConfig(this.db, input) }
  clearConfig(): void { clearRemoteConfig(this.db) }
  testConnection(cfg: RemoteConfig) { return testConnection(cfg) }
  upload(cfg: RemoteConfig, row: { id: string; instanceId: string; filename: string; createdAt: string; sha256: string; data: Buffer }) { return upload(cfg, row) }
  listRows(cfg: RemoteConfig, instanceId?: string) { return listRows(cfg, instanceId) }
  fetchRow(cfg: RemoteConfig, id: string) { return fetchRow(cfg, id) }
  deleteRow(cfg: RemoteConfig, id: string) { return deleteRow(cfg, id) }
  pruneRows(cfg: RemoteConfig, keep?: number, instanceId?: string) { return pruneRows(cfg, keep, instanceId) }
}
