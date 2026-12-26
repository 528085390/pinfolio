import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { attachmentIdsIn } from '../../server/attachments/core.js'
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

export type CanonicalColumnType =
  | 'text'
  | 'int'
  | 'bigint'
  | 'float'
  | 'boolean'
  | 'json'
  | 'timestamptz'

/**
 * 21 张 SQLite v11 ↔ PG17 公共列的显式类型契约。
 * PG17 新增列（如 attachments.state）不列入此交集，确保跨引擎对账 SHA-256 严格一致。
 */
export const TABLE_COLUMN_TYPES: Record<SqliteV11Table, Record<string, CanonicalColumnType>> = {
  settings: {
    key: 'text',
    value: 'text',
  },
  sessions: {
    id: 'text',
    token_hash: 'text',
    created_at: 'timestamptz',
    last_seen_at: 'timestamptz',
    expires_at: 'timestamptz',
    ua: 'text',
    ip: 'text',
  },
  api_tokens: {
    id: 'text',
    name: 'text',
    token_hash: 'text',
    created_at: 'timestamptz',
    last_used_at: 'timestamptz',
  },
  tags: {
    id: 'bigint',
    name: 'text',
    color: 'text',
  },
  field_defs: {
    id: 'bigint',
    key: 'text',
    label: 'text',
    type: 'text',
    options: 'json',
    sort: 'int',
  },
  assets: {
    id: 'bigint',
    name: 'text',
    kind: 'text',
    status: 'text',
    location: 'text',
    vendor: 'text',
    serial: 'text',
    price: 'float',
    currency: 'text',
    purchased_at: 'text',
    expires_at: 'text',
    url: 'text',
    notes: 'text',
    custom: 'json',
    created_at: 'timestamptz',
    updated_at: 'timestamptz',
  },
  notes: {
    id: 'bigint',
    content: 'text',
    pinned: 'boolean',
    archived: 'boolean',
    done: 'boolean',
    asset_id: 'bigint',
    created_at: 'timestamptz',
    updated_at: 'timestamptz',
  },
  note_tags: {
    note_id: 'bigint',
    tag_id: 'bigint',
  },
  asset_tags: {
    asset_id: 'bigint',
    tag_id: 'bigint',
  },
  attachments: {
    id: 'bigint',
    note_id: 'bigint',
    kind: 'text',
    mime: 'text',
    ext: 'text',
    bytes: 'bigint',
    name: 'text',
    storage: 'text',
    object_key: 'text',
    sha256: 'text',
    created_at: 'timestamptz',
    orphaned_at: 'timestamptz',
  },
  note_attachments: {
    note_id: 'bigint',
    attachment_id: 'bigint',
    created_at: 'timestamptz',
  },
  monitors: {
    id: 'bigint',
    name: 'text',
    type: 'text',
    group_name: 'text',
    active: 'boolean',
    interval: 'int',
    timeout: 'int',
    maxretries: 'int',
    retry_interval: 'int',
    show_msg: 'boolean',
    url: 'text',
    keyword: 'text',
    invert_keyword: 'boolean',
    accepted_statuscodes: 'text',
    hostname: 'text',
    port: 'int',
    ssh_username: 'text',
    ssh_password: 'text',
    ssh_private_key: 'text',
    ssh_passphrase: 'text',
    ssh_auth_method: 'text',
    ssh_command: 'text',
    push_token: 'text',
    outbound_mode: 'text',
    policy_json: 'json',
    description: 'text',
    created_at: 'timestamptz',
    updated_at: 'timestamptz',
  },
  heartbeats: {
    id: 'bigint',
    monitor_id: 'bigint',
    status: 'int',
    ping: 'int',
    msg: 'text',
    time: 'timestamptz',
    duration: 'int',
    down_count: 'int',
    outbound_mode: 'text',
    outbound_result: 'text',
    outbound_version: 'text',
  },
  mail_accounts: {
    id: 'bigint',
    label: 'text',
    email: 'text',
    host: 'text',
    port: 'int',
    username: 'text',
    password: 'text',
    security: 'text',
    proxy: 'text',
    enabled: 'boolean',
    sort: 'int',
    created_at: 'timestamptz',
    updated_at: 'timestamptz',
  },
  mail_local_read: {
    account_id: 'bigint',
    folder: 'text',
    uid: 'bigint',
    read_at: 'timestamptz',
  },
  mail_messages: {
    account_id: 'bigint',
    folder: 'text',
    uid: 'bigint',
    subject: 'text',
    from_name: 'text',
    from_addr: 'text',
    to_json: 'json',
    date: 'text',
    ts: 'bigint',
    snippet: 'text',
    unread: 'boolean',
    flagged: 'boolean',
    size: 'bigint',
    synced_at: 'timestamptz',
  },
  mail_bodies: {
    account_id: 'bigint',
    folder: 'text',
    uid: 'bigint',
    subject: 'text',
    from_json: 'json',
    to_json: 'json',
    cc_json: 'json',
    date: 'text',
    message_id: 'text',
    text: 'text',
    html: 'text',
    attachments_json: 'json',
    bytes: 'bigint',
    fetched_at: 'timestamptz',
  },
  mail_sync_state: {
    account_id: 'bigint',
    folder: 'text',
    uid_validity: 'bigint',
    uid_next: 'bigint',
    total: 'int',
    unseen: 'int',
    done: 'boolean',
    status: 'text',
    error: 'text',
    last_sync_at: 'timestamptz',
    ms: 'bigint',
  },
  host_metrics: {
    host: 'text',
    ts: 'bigint',
    data: 'json',
    received_at: 'timestamptz',
  },
  asset_renewals: {
    id: 'bigint',
    asset_id: 'bigint',
    asset_name: 'text',
    old_due: 'text',
    new_due: 'text',
    amount_minor: 'bigint',
    currency: 'text',
    paid_at: 'text',
    note_id: 'bigint',
    request_id: 'text',
    created_at: 'timestamptz',
    request_hash: 'text',
  },
  renewal_reminders: {
    asset_id: 'bigint',
    due: 'text',
    shown_at: 'timestamptz',
    snooze_until: 'text',
  },
}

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
  /** 按跨引擎统一的逻辑位置统计（如 metrics.base、mail_accounts.password） */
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
  /** 正文引用集合（attachmentIdsIn）与 note_attachments 双向差集条数 */
  bodyVsLinkMismatch: number
  /** attachments.note_id 兼容缓存与 note_attachments 不一致的附件行数 */
  cacheMismatch: number
}

export interface DatabaseDigest {
  engine: 'sqlite-v11' | 'pg17'
  tableCount: number
  tables: Record<string, TableDigest>
  foreignKeys: ForeignKeyReport
  secrets: SecretDigestReport
  attachments: AttachmentConsistencyReport
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === 'bigint') return value.toString()
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'number') return Object.is(value, -0) ? 0 : value
  if (Array.isArray(value)) return value.map(canonicalizeJsonValue)
  if (typeof value === 'object') {
    const sorted: Record<string, unknown> = {}
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[k] = canonicalizeJsonValue((value as Record<string, unknown>)[k])
    }
    return sorted
  }
  return value
}

function canonicalizeTypedValue(value: unknown, type: CanonicalColumnType): unknown {
  if (value === null || value === undefined) return null
  switch (type) {
    case 'boolean':
      return value === true || value === 1 || value === '1' || value === 'true' ? 1 : 0
    case 'json': {
      const parsed = typeof value === 'string' ? JSON.parse(value) : value
      return canonicalizeJsonValue(parsed)
    }
    case 'timestamptz': {
      const d = value instanceof Date ? value : new Date(String(value))
      if (Number.isNaN(d.getTime())) {
        throw new Error(`非法 timestamptz 值: ${String(value)}`)
      }
      return d.toISOString()
    }
    case 'bigint':
    case 'int': {
      if (typeof value === 'string') {
        const trimmed = value.trim()
        if (trimmed === '') return '0'
        return BigInt(trimmed).toString()
      }
      if (typeof value === 'bigint') return value.toString()
      return BigInt(Math.trunc(Number(value))).toString()
    }
    case 'float': {
      const n = Number(value)
      return Object.is(n, -0) ? 0 : n
    }
    case 'text':
      return String(value)
  }
}

/**
 * 按 TABLE_COLUMN_TYPES 将任意存储引擎（SQLite 或 pg）返回的行规范化为跨引擎一致的对象。
 * 仅包含 SQLite v11 ↔ PG17 公共列，自动忽略 PG 新增列（如 attachments.state）。
 */
export function canonicalizeRow(
  table: SqliteV11Table,
  row: Record<string, unknown>,
): Record<string, unknown> {
  const colTypes = TABLE_COLUMN_TYPES[table]
  const out: Record<string, unknown> = {}
  for (const col of Object.keys(colTypes).sort()) {
    out[col] = canonicalizeTypedValue(row[col], colTypes[col])
  }
  return out
}

/** 对已按主键稳定排序的行列表计算跨引擎一致的 SHA-256 摘要。 */
export function hashCanonicalRows(
  table: SqliteV11Table,
  rows: ReadonlyArray<Record<string, unknown>>,
): string {
  const hash = createHash('sha256')
  for (const row of rows) {
    hash.update(JSON.stringify(canonicalizeRow(table, row)))
    hash.update('\n')
  }
  return hash.digest('hex')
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
    let maxId: number | null = null
    if (meta.idCol) {
      const m = db.prepare(`SELECT MAX(${meta.idCol}) AS m FROM ${table}`).get() as { m?: number | null }
      maxId = m?.m === null || m?.m === undefined ? null : Number(m.m)
    }
    tables[table] = {
      table,
      rowCount: rows.length,
      maxId,
      sha256: hashCanonicalRows(table, rows),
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

  // 密文前缀统计与可解密校验（byLocation 使用跨引擎统一的逻辑位置键）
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
      checkEncryptedField(secrets, 'metrics.base', parsed?.base, secretKey)
    } catch {
      /* ignore malformed JSON */
    }
  }

  // 附件对象存在性 + note_attachments 双向对账 + note_id 兼容缓存校验
  const attRows = db
    .prepare('SELECT id, note_id, ext, storage, orphaned_at FROM attachments ORDER BY id ASC')
    .all() as Array<{ id: number; note_id: number | null; ext: string; storage: string; orphaned_at: string | null }>
  const existingAttIds = new Set(attRows.map((a) => Number(a.id)))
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

  const linkRows = db
    .prepare('SELECT note_id, attachment_id FROM note_attachments ORDER BY note_id ASC, attachment_id ASC')
    .all() as Array<{ note_id: number; attachment_id: number }>
  const linkPairs = new Set<string>()
  const linkedNotesByAtt = new Map<number, Set<number>>()
  for (const lr of linkRows) {
    const nid = Number(lr.note_id)
    const aid = Number(lr.attachment_id)
    linkPairs.add(`${nid}:${aid}`)
    let s = linkedNotesByAtt.get(aid)
    if (!s) {
      s = new Set<number>()
      linkedNotesByAtt.set(aid, s)
    }
    s.add(nid)
  }

  const noteRows = db
    .prepare('SELECT id, content FROM notes ORDER BY id ASC')
    .all() as Array<{ id: number; content: string }>
  const bodyPairs = new Set<string>()
  for (const n of noteRows) {
    for (const aid of attachmentIdsIn(n.content)) {
      if (existingAttIds.has(aid)) bodyPairs.add(`${Number(n.id)}:${aid}`)
    }
  }

  let bodyVsLinkMismatch = 0
  for (const p of bodyPairs) {
    if (!linkPairs.has(p)) bodyVsLinkMismatch++
  }
  for (const p of linkPairs) {
    if (!bodyPairs.has(p)) bodyVsLinkMismatch++
  }

  let cacheMismatch = 0
  for (const att of attRows) {
    const linked = linkedNotesByAtt.get(Number(att.id))
    if (!linked || linked.size === 0) {
      if (att.note_id !== null && att.note_id !== undefined) cacheMismatch++
    } else {
      if (att.note_id === null || att.note_id === undefined || !linked.has(Number(att.note_id))) {
        cacheMismatch++
      }
    }
  }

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
      noteAttachmentLinks: linkRows.length,
      danglingNoteAttachmentLinks: Number(danglingCount.n),
      bodyVsLinkMismatch,
      cacheMismatch,
    },
  }
}
