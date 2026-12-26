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
    const whereClause =
      table === 'settings'
        ? "WHERE key NOT IN ('metrics.base', 'services.monitorLabels')"
        : ''
    const rows = db
      .prepare(`SELECT * FROM ${table} ${whereClause} ORDER BY ${meta.orderBy}`)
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
