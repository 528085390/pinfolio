import type { DatabaseSync } from 'node:sqlite'
import { snapshotBeforeMigrate } from './backup/premigrate.js'
import { ATTACHMENTS_SCHEMA } from './schema/attachments.js'
import { attachmentIdsIn } from './attachments/core.js'
import { PROJECTS_COLLAB_SCHEMA } from './schema/projects.js'
import { EVENTS_SCHEMA } from './schema/events.js'
import { EVENT_WEBHOOKS_SCHEMA } from './schema/event-webhooks.js'
import { RELATIONS_SCHEMA } from './schema/relations.js'
import { TASKS_SCHEMA } from './schema/tasks.js'
import { QUEUE_ATTEMPTS_SCHEMA } from './schema/queue-attempts.js'
import { INBOX_SCHEMA } from './schema/inbox.js'
import { AUTOMATION_SCHEMA } from './schema/automation-rules.js'
import { INBOX_ENRICHMENT_SCHEMA } from './schema/inbox-enrichment.js'
import { INBOX_UPLOAD_INTENTS_SCHEMA } from './schema/inbox-upload-intents.js'
import { NOTE_SCOPE_COLUMN_SQL, NOTE_SCOPE_INDEX_SQL } from './schema/note-scope.js'
import { DB_PERF_INDEXES } from './schema/db-perf-indexes.js'
import { SAVED_VIEWS_SCHEMA } from './schema/saved-views.js'
import { AGENT_ACCESS_SCHEMA } from './schema/agent-access.js'
import { CORE_SCHEMA } from './schema/core.js'
import { MAIL_CACHE_SCHEMA, MAIL_SCHEMA } from './schema/mail.js'
import { METRICS_SCHEMA } from './schema/metrics.js'
import { NOTIFICATION_SCHEMA } from './schema/notifications.js'
import { INCIDENT_SCHEMA } from './schema/incidents.js'
import { MONITOR_SCHEMA, PUSH_WATCH_SCHEMA } from './schema/monitor.js'
import { PRESET_TAGS } from './tags.js'
import { t } from './i18n.js'

// 表结构演进：只追加、不改旧步，每步一个事务。
// 版本号存在 PRAGMA user_version 里；老库（user_version = 0）由 v1 兜底归一。

export type Migration = { version: number; up: (db: DatabaseSync) => void }

const SCHEMA = [CORE_SCHEMA, MAIL_SCHEMA, METRICS_SCHEMA, ATTACHMENTS_SCHEMA, MONITOR_SCHEMA].join('\n')

// 迁移前钩子：05 的自动备份注册进来，迁移前先快照一份。
const preMigrateHooks: Array<() => void> = []

export function registerPreMigrate(fn: () => void) {
  preMigrateHooks.push(fn)
}

export function currentVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
  return Number(row?.user_version ?? 0)
}

function columns(db: DatabaseSync, table: string): string[] {
  return db.prepare('PRAGMA table_info(' + table + ')').all().map((r: any) => String(r.name))
}

// v1：现有表结构基线 + 老库补列 + 预设标签（原 db.ts:67-86 的三段逻辑）。
function v1(db: DatabaseSync) {
  db.exec(SCHEMA)

  // 2026-10-20：便签增加「已完成」
  if (!columns(db, 'notes').includes('done')) {
    db.exec('ALTER TABLE notes ADD COLUMN done INTEGER NOT NULL DEFAULT 0')
  }
  // 2026-10-21：国内直连 imap.gmail.com 被墙，邮件账号需要 SOCKS5 代理
  if (!columns(db, 'mail_accounts').includes('proxy')) {
    db.exec("ALTER TABLE mail_accounts ADD COLUMN proxy TEXT NOT NULL DEFAULT ''")
  }

  // 预设标签只写一次（删掉不会再被塞回来）
  const insert = db.prepare('INSERT INTO tags (name, color) VALUES (?, ?) ON CONFLICT(name) DO NOTHING')
  for (const [name, color] of PRESET_TAGS) insert.run(name, color)
}

// v2：鉴权（见 docs/superpowers/specs/2026-10-23-pinfolio-oss/02-auth.md）
const AUTH_SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id           TEXT PRIMARY KEY,
  token_hash   TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  ua           TEXT NOT NULL DEFAULT '',
  ip           TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS api_tokens (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  token_hash   TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  last_used_at TEXT
);
`

function v2(db: DatabaseSync) {
  db.exec(AUTH_SCHEMA)
}

// v3：便签图片（2026-10-26）。只新建一张表，不动旧表；真身在 data/uploads/。
// 老库走到这里时 v1 已经跑过（那时 SCHEMA 里还没有这张表），所以单独补一步。
function v3(db: DatabaseSync) {
  db.exec(ATTACHMENTS_SCHEMA)
}

// v4：原生观测引擎（2026-11-08 内化，2026-11-09 纳入统一迁移）。
// 新建 monitors 与 heartbeats 表及索引；若已存在则由 CREATE TABLE IF NOT EXISTS 幂等放行。
function v4(db: DatabaseSync) {
  db.exec(MONITOR_SCHEMA)
}

// v5：便签附件升级成「任意类型 + 对象存储」（2026-11-10）。
// 只加列，不动已有数据：老行 kind 默认 image、storage 默认 local、object_key 为 NULL。
// CREATE TABLE IF NOT EXISTS 里的新列对老库不起作用，所以这里必须显式 ALTER。
function v5(db: DatabaseSync) {
  const have = new Set(columns(db, 'attachments'))
  if (!have.has('kind')) db.exec("ALTER TABLE attachments ADD COLUMN kind TEXT NOT NULL DEFAULT 'image'")
  if (!have.has('storage')) db.exec("ALTER TABLE attachments ADD COLUMN storage TEXT NOT NULL DEFAULT 'local'")
  if (!have.has('object_key')) db.exec('ALTER TABLE attachments ADD COLUMN object_key TEXT')
  if (!have.has('sha256')) db.exec('ALTER TABLE attachments ADD COLUMN sha256 TEXT')
}

// v6：邮件增量同步落库（2026-11-12）。新建 mail_messages / mail_bodies / mail_sync_state，
// 让「点进邮件页就重新全量拉一遍」变成「后台增量同步 + 页面读库」。不动老表。
function v6(db: DatabaseSync) {
  db.exec(MAIL_CACHE_SCHEMA)
}

// v7：多张便签共用附件（2026-12-25）。新增 note_attachments 多对多表与 orphaned_at，
// 按全部便签正文回填并校正 note_id；重复执行不改结果（幂等）。
function v7(db: DatabaseSync) {
  // 老库先补列，再执行 schema（里面含 orphaned_at 索引，否则会报 no such column）
  if (!columns(db, 'attachments').includes('orphaned_at')) {
    db.exec('ALTER TABLE attachments ADD COLUMN orphaned_at TEXT')
  }
  db.exec(ATTACHMENTS_SCHEMA)

  // 正文是唯一真相：扫全部便签正文，得到 attachment_id -> note_id[] 的完整映射
  const noteRows = db.prepare('SELECT id, content FROM notes').all() as Array<{ id: number; content: string }>
  const linkedByAttachment = new Map<number, number[]>()
  for (const note of noteRows) {
    for (const aid of attachmentIdsIn(note.content)) {
      const list = linkedByAttachment.get(aid)
      if (list) list.push(Number(note.id))
      else linkedByAttachment.set(aid, [Number(note.id)])
    }
  }

  const now = new Date().toISOString()
  const exists = db.prepare('SELECT 1 FROM attachments WHERE id = ?')
  const insertLink = db.prepare(
    'INSERT OR IGNORE INTO note_attachments (note_id, attachment_id, created_at) VALUES (?, ?, ?)',
  )
  for (const [aid, noteIds] of linkedByAttachment) {
    if (!exists.get(aid)) continue // 正文里写了不存在的附件 id，跳过
    for (const nid of noteIds) insertLink.run(nid, aid, now)
  }

  // 校正兼容缓存 note_id 与解绑时间：有引用就清 orphaned_at；
  // 无引用一律以迁移当时的 now 作为孤儿起点（绝不用 created_at，避免线上升级后首次清扫零宽限期误删）。
  const atts = db.prepare('SELECT id, note_id, created_at FROM attachments').all() as Array<{
    id: number; note_id: number | null; created_at: string
  }>
  const update = db.prepare('UPDATE attachments SET note_id = ?, orphaned_at = ? WHERE id = ?')
  for (const att of atts) {
    const noteIds = linkedByAttachment.get(att.id) ?? []
    if (noteIds.length) {
      const first = noteIds.includes(att.note_id as number) ? att.note_id : noteIds[0]
      update.run(first, null, att.id)
    } else {
      update.run(null, now, att.id)
    }
  }
}

// v8：心跳记录实际出口（2026-12-25）。历史行三列均为 NULL，界面显示「未知」，不伪造出口。
function v8(db: DatabaseSync) {
  const have = new Set(columns(db, 'heartbeats'))
  if (!have.has('outbound_mode')) db.exec('ALTER TABLE heartbeats ADD COLUMN outbound_mode TEXT')
  if (!have.has('outbound_result')) db.exec('ALTER TABLE heartbeats ADD COLUMN outbound_result TEXT')
  if (!have.has('outbound_version')) db.exec('ALTER TABLE heartbeats ADD COLUMN outbound_version TEXT')
}

// v9：资产到期与状态联合索引（2026-12-25）。只追加索引，不动旧表结构与历史迁移步。
function v9(db: DatabaseSync) {
  db.exec('CREATE INDEX IF NOT EXISTS idx_assets_expires_status ON assets(expires_at, status)')
}

// v10：观测项补齐 retry_interval 与 show_msg 列（2026-12-26）。
// 旧记录 retry_interval 默认 5 秒（沿用原引擎硬编码快速重试，避免升级改变探测频率），
// show_msg 默认 0（卡片不常显最近一次消息）。幂等检查防止新建空库或重复执行报错。
function v10(db: DatabaseSync) {
  const have = new Set(columns(db, 'monitors'))
  if (!have.has('retry_interval')) db.exec('ALTER TABLE monitors ADD COLUMN retry_interval INTEGER NOT NULL DEFAULT 5')
  if (!have.has('show_msg')) db.exec('ALTER TABLE monitors ADD COLUMN show_msg INTEGER NOT NULL DEFAULT 0')
}

// 请求摘要独立于可编辑、可删除的关联便签，重试时无需保存正文副本。
function v11(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS asset_renewals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_id INTEGER REFERENCES assets(id) ON DELETE SET NULL,
      asset_name TEXT NOT NULL, old_due TEXT NOT NULL, new_due TEXT NOT NULL,
      amount_minor INTEGER, currency TEXT, paid_at TEXT NOT NULL,
      note_id INTEGER REFERENCES notes(id) ON DELETE SET NULL,
      request_id TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL,
      request_hash TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_asset_renewals_paid ON asset_renewals(asset_id, paid_at DESC);
    CREATE TABLE IF NOT EXISTS renewal_reminders (
      asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
      due TEXT NOT NULL, shown_at TEXT, snooze_until TEXT,
      PRIMARY KEY (asset_id, due)
    );
  `)
  if (!columns(db, 'asset_renewals').includes('request_hash')) db.exec('ALTER TABLE asset_renewals ADD COLUMN request_hash TEXT')
}

function v12(db: DatabaseSync) {
  db.exec(PUSH_WATCH_SCHEMA)
}

export const MIGRATIONS: Migration[] = [
  { version: 1, up: v1 },
  { version: 2, up: v2 },
  { version: 3, up: v3 },
  { version: 4, up: v4 },
  { version: 5, up: v5 },
  { version: 6, up: v6 },
  { version: 7, up: v7 },
  { version: 8, up: v8 },
  { version: 9, up: v9 },
  { version: 10, up: v10 },
  { version: 11, up: v11 },
  { version: 12, up: v12 },
  { version: 13, up: db => db.exec(INCIDENT_SCHEMA) },
  { version: 14, up: db => db.exec(NOTIFICATION_SCHEMA) },
  { version: 15, up: db => db.exec(AGENT_ACCESS_SCHEMA) },
  { version: 16, up: db => db.exec(INBOX_SCHEMA) },
  { version: 17, up: db => db.exec(TASKS_SCHEMA) },
  { version: 18, up: db => db.exec(PROJECTS_COLLAB_SCHEMA) },
  { version: 19, up: db => db.exec(EVENTS_SCHEMA) },
  { version: 20, up: db => db.exec(EVENT_WEBHOOKS_SCHEMA) },
  { version: 21, up: db => db.exec(RELATIONS_SCHEMA) },
  { version: 22, up: db => db.exec(INBOX_ENRICHMENT_SCHEMA) },
  { version: 23, up: db => db.exec(AUTOMATION_SCHEMA) },
  { version: 24, up: db => db.exec(SAVED_VIEWS_SCHEMA) },
  { version: 25, up: db => db.exec(QUEUE_ATTEMPTS_SCHEMA) },
  { version: 26, up: db => db.exec(INBOX_UPLOAD_INTENTS_SCHEMA) },
  {
    version: 27,
    up: db => {
      if (!columns(db, 'notes').includes('scope')) db.exec(NOTE_SCOPE_COLUMN_SQL)
      db.exec(NOTE_SCOPE_INDEX_SQL)
    },
  },
  { version: 28, up: db => db.exec(DB_PERF_INDEXES) },
]

export type MigrateOptions = {
  /** 给了就拍迁移前快照（data/backups/pre-migrate-v<旧版本>-<时间戳>.db，保留 5 份） */
  dataDir?: string
  keep?: number
}

export function migrate(db: DatabaseSync, migrations: Migration[] = MIGRATIONS, opts: MigrateOptions = {}): number {
  const from = currentVersion(db)
  const pending = migrations.filter((m) => m.version > from).sort((a, b) => a.version - b.version)
  if (pending.length === 0) return from
  for (const hook of preMigrateHooks) hook()
  if (opts.dataDir) {
    try {
      const file = snapshotBeforeMigrate(db, opts.dataDir, from, opts.keep ?? 5)
      if (file) console.log('  迁移前已备份  ->  ' + file)
    } catch (err) {
      // 拍不了快照就不升级：宁可不升，也不要留下没有退路的半迁移库
      throw new Error(t('迁移前备份失败，已中止升级：') + (err instanceof Error ? err.message : String(err)))
    }
  }
  for (const m of pending) {
    db.exec('BEGIN')
    try {
      m.up(db)
      db.exec('PRAGMA user_version = ' + m.version)
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  }
  return currentVersion(db)
}
