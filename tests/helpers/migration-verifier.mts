import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { decryptText, isEncrypted } from '../../server/secrets/crypto.js'

/** SQLite v11 全部 21 张业务表清单（与 server/schema/* 及 server/migrations.ts 一一对应） */
export const ALL_SQLITE_V11_TABLES = [
  'settings',
  'sessions',
  'api_tokens',
  'tags',
  'field_defs',
  'assets',
  'notes',
  'note_tags',
  'asset_tags',
  'attachments',
  'note_attachments',
  'monitors',
  'heartbeats',
  'mail_accounts',
  'mail_local_read',
  'mail_messages',
  'mail_bodies',
  'mail_sync_state',
  'host_metrics',
  'asset_renewals',
  'renewal_reminders',
] as const

export type SqliteV11Table = (typeof ALL_SQLITE_V11_TABLES)[number]

/** 每张表的稳定主键排序与可选的自增 ID 列 */
const TABLE_META: Record<SqliteV11Table, { orderBy: string; idCol: string | null }> = {
  settings: { orderBy: 'key ASC', idCol: null },
  sessions: { orderBy: 'id ASC', idCol: null },
  api_tokens: { orderBy: 'id ASC', idCol: null },
  tags: { orderBy: 'id ASC', idCol: 'id' },
  field_defs: { orderBy: 'id ASC', idCol: 'id' },
  assets: { orderBy: 'id ASC', idCol: 'id' },
  notes: { orderBy: 'id ASC', idCol: 'id' },
  note_tags: { orderBy: 'note_id ASC, tag_id ASC', idCol: null },
  asset_tags: { orderBy: 'asset_id ASC, tag_id ASC', idCol: null },
  attachments: { orderBy: 'id ASC', idCol: 'id' },
  note_attachments: { orderBy: 'note_id ASC, attachment_id ASC', idCol: null },
  monitors: { orderBy: 'id ASC', idCol: 'id' },
  heartbeats: { orderBy: 'id ASC', idCol: 'id' },
  mail_accounts: { orderBy: 'id ASC', idCol: 'id' },
  mail_local_read: { orderBy: 'account_id ASC, folder ASC, uid ASC', idCol: null },
  mail_messages: { orderBy: 'account_id ASC, folder ASC, uid ASC', idCol: null },
  mail_bodies: { orderBy: 'account_id ASC, folder ASC, uid ASC', idCol: null },
  mail_sync_state: { orderBy: 'account_id ASC, folder ASC', idCol: null },
  host_metrics: { orderBy: 'host ASC, ts ASC', idCol: null },
  asset_renewals: { orderBy: 'id ASC', idCol: 'id' },
  renewal_reminders: { orderBy: 'asset_id ASC, due ASC', idCol: null },
}

export interface TableDigest {
  table: string
  rowCount: number
  maxId: number | null
  sha256: string
}

export interface ForeignKeyReport {
  sqliteViolations: number
  orphanMailBodies: number
  orphanMailSyncState: number
  orphanMailLocalRead: number
}

export interface SecretDigestReport {
  totalEncrypted: number
  decryptableCount: number
  failedCount: number
  byLocation: Record<string, number>
}

export interface AttachmentConsistencyReport {
  totalRows: number
  localRows: number
  s3Rows: number
  missingLocalFiles: number[]
  orphanGraceRows: number
  noteAttachmentLinks: number
  danglingNoteAttachmentLinks: number
}

export interface DatabaseDigest {
  engine: 'sqlite-v11' | 'pg17'
  tableCount: number
  tables: Record<string, TableDigest>
  foreignKeys: ForeignKeyReport
  secrets: SecretDigestReport
  attachments: AttachmentConsistencyReport
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === 'bigint') return value.toString()
  if (Array.isArray(value)) return value.map(canonicalizeValue)
  if (typeof value === 'object') {
    const sorted: Record<string, unknown> = {}
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[k] = canonicalizeValue((value as Record<string, unknown>)[k])
    }
    return sorted
  }
  return value
}

function canonicalJson(row: Record<string, unknown>): string {
  return JSON.stringify(canonicalizeValue(row))
}

function checkEncryptedField(
  report: SecretDigestReport,
  location: string,
  value: unknown,
  secretKey: Buffer,
): void {
  if (typeof value !== 'string' || !isEncrypted(value)) return
  report.totalEncrypted++
  report.byLocation[location] = (report.byLocation[location] ?? 0) + 1
  try {
    decryptText(value, secretKey)
    report.decryptableCount++
  } catch {
    report.failedCount++
  }
}

/**
 * 从 SQLite v11 实例提取确定性对账摘要（供 R4 迁库工具与 PG17 侧 extractPgDigest 逐项零差异比对）。
 */
export function extractSqliteV11Digest(
  db: DatabaseSync,
  dataDir: string,
  secretKey: Buffer,
): DatabaseDigest {
  const tables: Record<string, TableDigest> = {}

  for (const table of ALL_SQLITE_V11_TABLES) {
    const meta = TABLE_META[table]
    const rows = db
      .prepare(`SELECT * FROM ${table} ORDER BY ${meta.orderBy}`)
      .all() as Array<Record<string, unknown>>
    const hash = createHash('sha256')
    for (const row of rows) {
      hash.update(canonicalJson(row))
      hash.update('\n')
    }
    let maxId: number | null = null
    if (meta.idCol) {
      const m = db.prepare(`SELECT MAX(${meta.idCol}) AS m FROM ${table}`).get() as { m?: number | null }
      maxId = m?.m === null || m?.m === undefined ? null : Number(m.m)
    }
    tables[table] = {
      table,
      rowCount: rows.length,
      maxId,
      sha256: hash.digest('hex'),
    }
  }

  // 外键完整性 + PG17 新增外键（mail_bodies / mail_sync_state / mail_local_read -> mail_accounts）孤儿检查
  const fkRows = db.prepare('PRAGMA foreign_key_check').all()
  const countOrphans = (tbl: string) => {
    const r = db
      .prepare(`SELECT COUNT(*) AS n FROM ${tbl} WHERE account_id NOT IN (SELECT id FROM mail_accounts)`)
      .get() as { n: number }
    return Number(r.n)
  }
  const foreignKeys: ForeignKeyReport = {
    sqliteViolations: fkRows.length,
    orphanMailBodies: countOrphans('mail_bodies'),
    orphanMailSyncState: countOrphans('mail_sync_state'),
    orphanMailLocalRead: countOrphans('mail_local_read'),
  }

  // 密文前缀统计与可解密校验
  const secrets: SecretDigestReport = {
    totalEncrypted: 0,
    decryptableCount: 0,
    failedCount: 0,
    byLocation: {},
  }
  for (const row of db.prepare('SELECT password, proxy FROM mail_accounts ORDER BY id ASC').all() as Array<Record<string, unknown>>) {
    checkEncryptedField(secrets, 'mail_accounts.password', row.password, secretKey)
    checkEncryptedField(secrets, 'mail_accounts.proxy', row.proxy, secretKey)
  }
  for (const row of db.prepare('SELECT ssh_password, ssh_private_key, ssh_passphrase FROM monitors ORDER BY id ASC').all() as Array<Record<string, unknown>>) {
    checkEncryptedField(secrets, 'monitors.ssh_password', row.ssh_password, secretKey)
    checkEncryptedField(secrets, 'monitors.ssh_private_key', row.ssh_private_key, secretKey)
    checkEncryptedField(secrets, 'monitors.ssh_passphrase', row.ssh_passphrase, secretKey)
  }
  const proxySetting = db.prepare("SELECT value FROM settings WHERE key = 'monitorOutboundProxy'").get() as { value?: string } | undefined
  if (proxySetting?.value) {
    try {
      const parsed = JSON.parse(proxySetting.value) as Record<string, unknown>
      checkEncryptedField(secrets, 'settings.monitorOutboundProxy.password', parsed?.password, secretKey)
    } catch {
      /* ignore malformed JSON */
    }
  }
  const metricsPath = join(dataDir, 'metrics.json')
  if (existsSync(metricsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(metricsPath, 'utf8')) as Record<string, unknown>
      checkEncryptedField(secrets, 'metrics.json.base', parsed?.base, secretKey)
    } catch {
      /* ignore malformed JSON */
    }
  }

  // 附件对象存在性与 note_attachments 引用一致性
  const attRows = db
    .prepare('SELECT id, ext, storage, orphaned_at FROM attachments ORDER BY id ASC')
    .all() as Array<{ id: number; ext: string; storage: string; orphaned_at: string | null }>
  const missingLocalFiles: number[] = []
  let localRows = 0
  let s3Rows = 0
  let orphanGraceRows = 0
  for (const att of attRows) {
    if (att.orphaned_at) orphanGraceRows++
    if (att.storage === 'local') {
      localRows++
      const file = join(dataDir, 'uploads', `${att.id}.${att.ext}`)
      if (!existsSync(file)) missingLocalFiles.push(Number(att.id))
    } else if (att.storage === 's3') {
      s3Rows++
    }
  }
  const noteAttCount = db.prepare('SELECT COUNT(*) AS n FROM note_attachments').get() as { n: number }
  const danglingCount = db
    .prepare(`
      SELECT COUNT(*) AS n FROM note_attachments na
      WHERE NOT EXISTS (SELECT 1 FROM notes n WHERE n.id = na.note_id)
         OR NOT EXISTS (SELECT 1 FROM attachments a WHERE a.id = na.attachment_id)
    `)
    .get() as { n: number }

  return {
    engine: 'sqlite-v11',
    tableCount: ALL_SQLITE_V11_TABLES.length,
    tables,
    foreignKeys,
    secrets,
    attachments: {
      totalRows: attRows.length,
      localRows,
      s3Rows,
      missingLocalFiles,
      orphanGraceRows,
      noteAttachmentLinks: Number(noteAttCount.n),
      danglingNoteAttachmentLinks: Number(danglingCount.n),
    },
  }
}
