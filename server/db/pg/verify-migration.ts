import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { attachmentIdsIn } from '../../attachments/core.js'
import { decryptText, isEncrypted } from '../../secrets/crypto.js'
import type { PgPoolHandle } from './pool.js'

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

/** 40 张带 BIGINT IDENTITY 主键的 PG 表（迁入后必须执行 setval 校准序列） */
export const PG_IDENTITY_TABLES = [
  'tags',
  'field_defs',
  'assets',
  'notes',
  'attachments',
  'asset_renewals',
  'monitors',
  'heartbeats',
  'mail_accounts',
  'service_deployments',
  'service_revisions',
  'incidents',
  'notification_channels',
  'notification_deliveries',
  'agent_tokens',
  'agent_audit',
  'inbox_items',
  'inbox_attachments',
  'inbox_enrichments',
  'inbox_upload_intents',
  'automation_rules', 'automation_runs',
  'tasks',
  'task_activities',
  'queue_attempts',
  'projects',
  'project_links',
  'task_progress_notes',
  'agent_proposals',
  'domain_events',
  'event_task_links',
  'event_subscriptions',
  'backup_runs',
  'host_alert_rules',
  'host_alert_episodes',
  'event_webhook_subscriptions',
  'event_webhook_deliveries',
  'resource_relations',
  'saved_views',
  'dashboard_widgets',
] as const

/** 删除尾行后仍须保留序列高水位的 28 张 IDENTITY 表（恢复与演练共用，防止复用历史授权/回执/事件/投递/自动化/视图/队列尝试/上传意图 ID） */
export const PG_HIGH_WATER_IDENTITY_TABLES = new Set<string>([
  'notes',
  'attachments',
  'inbox_items',
  'inbox_attachments',
  'inbox_enrichments',
  'inbox_upload_intents',
  'automation_rules', 'automation_runs',
  'tasks',
  'task_activities',
  'queue_attempts',
  'projects',
  'project_links',
  'task_progress_notes',
  'agent_proposals',
  'domain_events',
  'event_task_links',
  'event_subscriptions',
  'backup_runs',
  'host_alert_rules',
  'host_alert_episodes',
  'event_webhook_subscriptions',
  'event_webhook_deliveries',
  'resource_relations', 'assets', 'monitors',
  'saved_views',
  'dashboard_widgets',
])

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
export const TABLE_META: Record<SqliteV11Table, { orderBy: string; idCol: string | null }> = {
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

export interface MigrationMismatch {
  category: 'table' | 'foreign_key' | 'secret' | 'attachment'
  target: string
  field: string
  expected: unknown
  actual: unknown
}

export interface MigrationComparisonResult {
  ok: boolean
  mismatches: MigrationMismatch[]
  summary: {
    tablesTotal: number
    tablesMatched: number
  }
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

export function checkEncryptedField(
  report: SecretDigestReport,
  location: string,
  value: unknown,
  secretKey: Buffer | null,
): void {
  if (typeof value !== 'string' || !isEncrypted(value)) return
  report.totalEncrypted++
  report.byLocation[location] = (report.byLocation[location] ?? 0) + 1
  if (!secretKey) return
  try {
    decryptText(value, secretKey)
    report.decryptableCount++
  } catch {
    report.failedCount++
  }
}

/**
 * 从 PG17 实例提取确定性对账摘要（与 extractSqliteV11Digest 逐项对齐）。
 * 注意：settings 排除 PG 迁入的扩展配置键（metrics.base、services.monitorLabels）以便与 SQLite 21 表精确比对，
 * 但密文检查会显式校验 settings['metrics.base'] 并记入统一逻辑键 'metrics.base'。
 */
export async function extractPgDigest(
  pool: Pick<PgPoolHandle, 'query'>,
  dataDir: string,
  secretKey: Buffer | null,
): Promise<DatabaseDigest> {
  const tables: Record<string, TableDigest> = {}

  for (const table of ALL_SQLITE_V11_TABLES) {
    const meta = TABLE_META[table]
    const cols = Object.keys(TABLE_COLUMN_TYPES[table]).join(', ')
    const whereClause =
      table === 'settings'
        ? "WHERE key NOT IN ('metrics.base', 'services.monitorLabels')"
        : ''
    const res = await pool.query<Record<string, unknown>>(
      `SELECT ${cols} FROM ${table} ${whereClause} ORDER BY ${meta.orderBy}`,
    )
    let maxId: number | null = null
    if (meta.idCol) {
      const mRes = await pool.query<{ m: string | number | null }>(
        `SELECT MAX(${meta.idCol}) AS m FROM ${table}`,
      )
      const rawMax = mRes.rows[0]?.m
      maxId = rawMax === null || rawMax === undefined ? null : Number(rawMax)
    }
    tables[table] = {
      table,
      rowCount: res.rows.length,
      maxId,
      sha256: hashCanonicalRows(table, res.rows),
    }
  }

  // 外键孤儿检测（PG17 已建 CASCADE FK，正常情况下全部为 0）
  const countOrphans = async (tbl: string) => {
    const r = await pool.query<{ n: string | number }>(
      `SELECT COUNT(*) AS n FROM ${tbl} WHERE account_id NOT IN (SELECT id FROM mail_accounts)`,
    )
    return Number(r.rows[0]?.n ?? 0)
  }
  const foreignKeys: ForeignKeyReport = {
    sqliteViolations: 0,
    orphanMailBodies: await countOrphans('mail_bodies'),
    orphanMailSyncState: await countOrphans('mail_sync_state'),
    orphanMailLocalRead: await countOrphans('mail_local_read'),
  }

  // 密文前缀统计与可解密校验（byLocation 使用跨引擎统一的逻辑位置键）
  const secrets: SecretDigestReport = {
    totalEncrypted: 0,
    decryptableCount: 0,
    failedCount: 0,
    byLocation: {},
  }
  const mailAccRes = await pool.query<Record<string, unknown>>(
    'SELECT password, proxy FROM mail_accounts ORDER BY id ASC',
  )
  for (const row of mailAccRes.rows) {
    checkEncryptedField(secrets, 'mail_accounts.password', row.password, secretKey)
    checkEncryptedField(secrets, 'mail_accounts.proxy', row.proxy, secretKey)
  }
  const monRes = await pool.query<Record<string, unknown>>(
    'SELECT ssh_password, ssh_private_key, ssh_passphrase FROM monitors ORDER BY id ASC',
  )
  for (const row of monRes.rows) {
    checkEncryptedField(secrets, 'monitors.ssh_password', row.ssh_password, secretKey)
    checkEncryptedField(secrets, 'monitors.ssh_private_key', row.ssh_private_key, secretKey)
    checkEncryptedField(secrets, 'monitors.ssh_passphrase', row.ssh_passphrase, secretKey)
  }
  const proxyRes = await pool.query<{ value: string }>(
    "SELECT value FROM settings WHERE key = 'monitorOutboundProxy'",
  )
  if (proxyRes.rows[0]?.value) {
    try {
      const parsed = JSON.parse(proxyRes.rows[0].value) as Record<string, unknown>
      checkEncryptedField(secrets, 'settings.monitorOutboundProxy.password', parsed?.password, secretKey)
    } catch {
      /* ignore malformed JSON */
    }
  }
  const metricsBaseRes = await pool.query<{ value: string }>(
    "SELECT value FROM settings WHERE key = 'metrics.base'",
  )
  if (metricsBaseRes.rows[0]?.value) {
    checkEncryptedField(secrets, 'metrics.base', metricsBaseRes.rows[0].value, secretKey)
  }

  // 附件对象存在性 + note_attachments 双向对账 + note_id 兼容缓存校验
  const attRes = await pool.query<{
    id: string | number
    note_id: string | number | null
    ext: string
    storage: string
    orphaned_at: string | Date | null
  }>('SELECT id, note_id, ext, storage, orphaned_at FROM attachments ORDER BY id ASC')
  const attRows = attRes.rows.map((a) => ({
    id: Number(a.id),
    note_id: a.note_id === null || a.note_id === undefined ? null : Number(a.note_id),
    ext: String(a.ext),
    storage: String(a.storage),
    orphaned_at: a.orphaned_at,
  }))
  const existingAttIds = new Set(attRows.map((a) => a.id))
  const missingLocalFiles: number[] = []
  let localRows = 0
  let s3Rows = 0
  let orphanGraceRows = 0
  for (const att of attRows) {
    if (att.orphaned_at) orphanGraceRows++
    if (att.storage === 'local') {
      localRows++
      const file = join(dataDir, 'uploads', `${att.id}.${att.ext}`)
      if (!existsSync(file)) missingLocalFiles.push(att.id)
    } else if (att.storage === 's3') {
      s3Rows++
    }
  }

  const linkRes = await pool.query<{ note_id: string | number; attachment_id: string | number }>(
    'SELECT note_id, attachment_id FROM note_attachments ORDER BY note_id ASC, attachment_id ASC',
  )
  const linkPairs = new Set<string>()
  const linkedNotesByAtt = new Map<number, Set<number>>()
  for (const lr of linkRes.rows) {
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

  const noteRes = await pool.query<{ id: string | number; content: string }>(
    'SELECT id, content FROM notes ORDER BY id ASC',
  )
  const bodyPairs = new Set<string>()
  for (const n of noteRes.rows) {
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
    const linked = linkedNotesByAtt.get(att.id)
    if (!linked || linked.size === 0) {
      if (att.note_id !== null) cacheMismatch++
    } else if (att.note_id === null || !linked.has(att.note_id)) {
      cacheMismatch++
    }
  }

  const danglingRes = await pool.query<{ n: string | number }>(
    `SELECT COUNT(*) AS n FROM note_attachments na
     WHERE NOT EXISTS (SELECT 1 FROM notes n WHERE n.id = na.note_id)
        OR NOT EXISTS (SELECT 1 FROM attachments a WHERE a.id = na.attachment_id)`,
  )

  return {
    engine: 'pg17',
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
      noteAttachmentLinks: linkRes.rows.length,
      danglingNoteAttachmentLinks: Number(danglingRes.rows[0]?.n ?? 0),
      bodyVsLinkMismatch,
      cacheMismatch,
    },
  }
}

/**
 * 逐表零差异比对 SQLite v11 摘要与 PG17 摘要。
 */
export function compareMigrationDigests(
  sqliteDigest: DatabaseDigest,
  pgDigest: DatabaseDigest,
): MigrationComparisonResult {
  const mismatches: MigrationMismatch[] = []
  let tablesMatched = 0

  for (const table of ALL_SQLITE_V11_TABLES) {
    const expected = sqliteDigest.tables[table]
    const actual = pgDigest.tables[table]
    let ok = true
    if (!expected || !actual) {
      mismatches.push({
        category: 'table',
        target: table,
        field: 'presence',
        expected: Boolean(expected),
        actual: Boolean(actual),
      })
      continue
    }
    if (expected.rowCount !== actual.rowCount) {
      ok = false
      mismatches.push({
        category: 'table',
        target: table,
        field: 'rowCount',
        expected: expected.rowCount,
        actual: actual.rowCount,
      })
    }
    if (expected.maxId !== actual.maxId) {
      ok = false
      mismatches.push({
        category: 'table',
        target: table,
        field: 'maxId',
        expected: expected.maxId,
        actual: actual.maxId,
      })
    }
    if (expected.sha256 !== actual.sha256) {
      ok = false
      mismatches.push({
        category: 'table',
        target: table,
        field: 'sha256',
        expected: expected.sha256,
        actual: actual.sha256,
      })
    }
    if (ok) tablesMatched++
  }

  // PG 外键必须零孤儿违规
  const fkChecks: Array<[keyof ForeignKeyReport, number]> = [
    ['orphanMailBodies', pgDigest.foreignKeys.orphanMailBodies],
    ['orphanMailSyncState', pgDigest.foreignKeys.orphanMailSyncState],
    ['orphanMailLocalRead', pgDigest.foreignKeys.orphanMailLocalRead],
  ]
  for (const [field, actual] of fkChecks) {
    if (actual !== 0) {
      mismatches.push({
        category: 'foreign_key',
        target: field,
        field: 'count',
        expected: 0,
        actual,
      })
    }
  }

  // 密文计数与逻辑位置严格一致（兼容 metrics.json.base 明文迁入 PG 后自动加密的情况）
  const autoSealedMetricsBase =
    (sqliteDigest.secrets.byLocation['metrics.base'] ?? 0) === 0 &&
    (pgDigest.secrets.byLocation['metrics.base'] ?? 0) === 1 &&
    pgDigest.secrets.failedCount === 0
  const expTotalEnc = sqliteDigest.secrets.totalEncrypted + (autoSealedMetricsBase ? 1 : 0)
  const expDecryptable = sqliteDigest.secrets.decryptableCount + (autoSealedMetricsBase ? 1 : 0)
  if (expTotalEnc !== pgDigest.secrets.totalEncrypted) {
    mismatches.push({
      category: 'secret',
      target: 'secrets',
      field: 'totalEncrypted',
      expected: expTotalEnc,
      actual: pgDigest.secrets.totalEncrypted,
    })
  }
  if (expDecryptable !== pgDigest.secrets.decryptableCount) {
    mismatches.push({
      category: 'secret',
      target: 'secrets',
      field: 'decryptableCount',
      expected: expDecryptable,
      actual: pgDigest.secrets.decryptableCount,
    })
  }
  if (sqliteDigest.secrets.failedCount !== pgDigest.secrets.failedCount) {
    mismatches.push({
      category: 'secret',
      target: 'secrets',
      field: 'failedCount',
      expected: sqliteDigest.secrets.failedCount,
      actual: pgDigest.secrets.failedCount,
    })
  }
  if (pgDigest.secrets.failedCount > 0) {
    mismatches.push({
      category: 'secret',
      target: 'secrets',
      field: 'pg_decrypt_failures',
      expected: 0,
      actual: pgDigest.secrets.failedCount,
    })
  }
  const allSecretKeys = new Set([
    ...Object.keys(sqliteDigest.secrets.byLocation),
    ...Object.keys(pgDigest.secrets.byLocation),
  ])
  for (const loc of [...allSecretKeys].sort()) {
    if (loc === 'metrics.base' && autoSealedMetricsBase) continue
    const exp = sqliteDigest.secrets.byLocation[loc] ?? 0
    const act = pgDigest.secrets.byLocation[loc] ?? 0
    if (exp !== act) {
      mismatches.push({
        category: 'secret',
        target: `secrets.${loc}`,
        field: 'count',
        expected: exp,
        actual: act,
      })
    }
  }

  // 附件一致性严格比对
  const attFields: Array<keyof AttachmentConsistencyReport> = [
    'totalRows',
    'localRows',
    's3Rows',
    'orphanGraceRows',
    'noteAttachmentLinks',
    'danglingNoteAttachmentLinks',
    'bodyVsLinkMismatch',
    'cacheMismatch',
  ]
  for (const field of attFields) {
    if (sqliteDigest.attachments[field] !== pgDigest.attachments[field]) {
      mismatches.push({
        category: 'attachment',
        target: 'attachments',
        field,
        expected: sqliteDigest.attachments[field],
        actual: pgDigest.attachments[field],
      })
    }
  }
  const expMissing = JSON.stringify(sqliteDigest.attachments.missingLocalFiles)
  const actMissing = JSON.stringify(pgDigest.attachments.missingLocalFiles)
  if (expMissing !== actMissing) {
    mismatches.push({
      category: 'attachment',
      target: 'attachments',
      field: 'missingLocalFiles',
      expected: sqliteDigest.attachments.missingLocalFiles,
      actual: pgDigest.attachments.missingLocalFiles,
    })
  }

  return {
    ok: mismatches.length === 0,
    mismatches,
    summary: {
      tablesTotal: ALL_SQLITE_V11_TABLES.length,
      tablesMatched,
    },
  }
}
