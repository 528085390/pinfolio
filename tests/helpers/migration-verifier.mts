import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { attachmentIdsIn } from '../../server/attachments/core.js'
import {
  ALL_SQLITE_V11_TABLES,
  checkEncryptedField,
  hashCanonicalRows,
  TABLE_META,
  type AttachmentConsistencyReport,
  type DatabaseDigest,
  type ForeignKeyReport,
  type SecretDigestReport,
  type TableDigest,
} from '../../server/db/pg/verify-migration.js'

export {
  ALL_SQLITE_V11_TABLES,
  canonicalizeRow,
  compareMigrationDigests,
  extractPgDigest,
  hashCanonicalRows,
  PG_IDENTITY_TABLES,
  TABLE_COLUMN_TYPES,
  TABLE_META,
  type AttachmentConsistencyReport,
  type CanonicalColumnType,
  type DatabaseDigest,
  type ForeignKeyReport,
  type MigrationComparisonResult,
  type MigrationMismatch,
  type SecretDigestReport,
  type SqliteV11Table,
  type TableDigest,
} from '../../server/db/pg/verify-migration.js'

export interface ExtractSqliteDigestOptions {
  /** 为 true 时使用与 migrateSqliteToPg 一致的孤儿过滤与悬空可空 FK 置 NULL 口径（用于含历史脏数据的生产迁库 CLI 对账）。 */
  sanitized?: boolean
}

function sanitizedSelectSql(table: string, orderBy: string): string {
  switch (table) {
    case 'mail_messages':
    case 'mail_bodies':
    case 'mail_sync_state':
    case 'mail_local_read':
      return `SELECT * FROM ${table} WHERE account_id IN (SELECT id FROM mail_accounts) ORDER BY ${orderBy}`
    case 'note_attachments':
      return `SELECT na.* FROM note_attachments na
              WHERE EXISTS (SELECT 1 FROM notes n WHERE n.id = na.note_id)
                AND EXISTS (SELECT 1 FROM attachments a WHERE a.id = na.attachment_id)
              ORDER BY ${orderBy}`
    case 'note_tags':
      return `SELECT nt.* FROM note_tags nt
              WHERE EXISTS (SELECT 1 FROM notes n WHERE n.id = nt.note_id)
                AND EXISTS (SELECT 1 FROM tags tg WHERE tg.id = nt.tag_id)
              ORDER BY ${orderBy}`
    case 'asset_tags':
      return `SELECT at.* FROM asset_tags at
              WHERE EXISTS (SELECT 1 FROM assets a WHERE a.id = at.asset_id)
                AND EXISTS (SELECT 1 FROM tags tg WHERE tg.id = at.tag_id)
              ORDER BY ${orderBy}`
    case 'heartbeats':
      return `SELECT * FROM heartbeats WHERE monitor_id IN (SELECT id FROM monitors) ORDER BY ${orderBy}`
    case 'renewal_reminders':
      return `SELECT * FROM renewal_reminders WHERE asset_id IN (SELECT id FROM assets) ORDER BY ${orderBy}`
    case 'notes':
      return `SELECT id, content, pinned, archived, done,
                     CASE WHEN asset_id IN (SELECT id FROM assets) THEN asset_id ELSE NULL END AS asset_id,
                     created_at, updated_at
              FROM notes ORDER BY ${orderBy}`
    case 'attachments':
      return `SELECT id,
                     CASE WHEN note_id IN (SELECT id FROM notes) THEN note_id ELSE NULL END AS note_id,
                     kind, mime, ext, bytes, name, storage, object_key, sha256, created_at, orphaned_at
              FROM attachments ORDER BY ${orderBy}`
    case 'asset_renewals':
      return `SELECT id,
                     CASE WHEN asset_id IN (SELECT id FROM assets) THEN asset_id ELSE NULL END AS asset_id,
                     asset_name, old_due, new_due, amount_minor, currency, paid_at,
                     CASE WHEN note_id IN (SELECT id FROM notes) THEN note_id ELSE NULL END AS note_id,
                     request_id, created_at, request_hash
              FROM asset_renewals ORDER BY ${orderBy}`
    case 'settings':
      return `SELECT * FROM settings WHERE key NOT IN ('metrics.base', 'services.monitorLabels') ORDER BY ${orderBy}`
    default:
      return `SELECT * FROM ${table} ORDER BY ${orderBy}`
  }
}

/**
 * 从 SQLite v11 实例提取确定性对账摘要（供 R4 迁库工具与 PG17 侧 extractPgDigest 逐项零差异比对）。
 */
export function extractSqliteV11Digest(
  db: DatabaseSync,
  dataDir: string,
  secretKey: Buffer,
  opts: ExtractSqliteDigestOptions = {},
): DatabaseDigest {
  const sanitized = opts.sanitized === true
  const tables: Record<string, TableDigest> = {}

  for (const table of ALL_SQLITE_V11_TABLES) {
    const meta = TABLE_META[table]
    const whereClause =
      table === 'settings'
        ? "WHERE key NOT IN ('metrics.base', 'services.monitorLabels')"
        : ''
    const sql = sanitized
      ? sanitizedSelectSql(table, meta.orderBy)
      : `SELECT * FROM ${table} ${whereClause} ORDER BY ${meta.orderBy}`
    const rows = db.prepare(sql).all() as Array<Record<string, unknown>>
    const canonicalInputRows = sanitized
      ? rows.map((r) => {
          const clean: Record<string, unknown> = {}
          for (const [k, v] of Object.entries(r)) {
            clean[k] = typeof v === 'string' && v.includes('\0') ? v.replaceAll('\0', '') : v
          }
          return clean
        })
      : rows
    let maxId: number | null = null
    if (meta.idCol) {
      if (sanitized) {
        let maxVal: number | null = null
        for (const r of rows) {
          const v = r[meta.idCol]
          if (v === null || v === undefined) continue
          const num = Number(v)
          if (maxVal === null || num > maxVal) maxVal = num
        }
        maxId = maxVal
      } else {
        const m = db.prepare(`SELECT MAX(${meta.idCol}) AS m FROM ${table}`).get() as { m?: number | null }
        maxId = m?.m === null || m?.m === undefined ? null : Number(m.m)
      }
    }
    tables[table] = {
      table,
      rowCount: rows.length,
      maxId,
      sha256: hashCanonicalRows(table, canonicalInputRows),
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
