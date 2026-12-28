import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { MIGRATIONS, migrate, currentVersion } from '../../server/migrations.js'
import { CORE_SCHEMA } from '../../server/schema/core.js'
import { MAIL_SCHEMA } from '../../server/schema/mail.js'

const tables = (db: DatabaseSync) =>
  db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r: any) => r.name)
const cols = (db: DatabaseSync, t: string) =>
  db.prepare('PRAGMA table_info(' + t + ')').all().map((r: any) => r.name)

test('空库迁移到最新版本，表齐全', () => {
  const db = new DatabaseSync(':memory:')
  const to = migrate(db, MIGRATIONS)
  assert.equal(to, MIGRATIONS[MIGRATIONS.length - 1].version)
  assert.equal(currentVersion(db), to)
  const t = tables(db)
  for (const name of ['tags', 'field_defs', 'assets', 'notes', 'note_tags', 'asset_tags', 'mail_accounts', 'mail_local_read', 'host_metrics', 'attachments', 'note_attachments', 'monitors', 'heartbeats']) {
    assert.ok(t.includes(name), '缺表 ' + name)
  }
  assert.ok(cols(db, 'attachments').includes('orphaned_at'))
})

test('预设标签写入一次，重复迁移不会重复塞', () => {
  const db = new DatabaseSync(':memory:')
  migrate(db, MIGRATIONS)
  const first = db.prepare('SELECT COUNT(*) AS n FROM tags').get() as any
  assert.ok(Number(first.n) > 0, '预设标签没写进去')
  migrate(db, MIGRATIONS)
  const second = db.prepare('SELECT COUNT(*) AS n FROM tags').get() as any
  assert.equal(Number(second.n), Number(first.n))
})

test('老库（user_version = 0、缺 done / proxy 列）归一到 v1', () => {
  // 造一个「老库」：先按真实 schema 建表，再把后加的两列删掉、版本号归零
  const db = new DatabaseSync(':memory:')
  db.exec(CORE_SCHEMA)
  db.exec(MAIL_SCHEMA)
  db.exec('ALTER TABLE notes DROP COLUMN done')
  db.exec('ALTER TABLE mail_accounts DROP COLUMN proxy')
  assert.ok(!cols(db, 'notes').includes('done'))
  assert.ok(!cols(db, 'mail_accounts').includes('proxy'))
  migrate(db, MIGRATIONS)
  assert.ok(cols(db, 'notes').includes('done'), 'notes.done 没补上')
  assert.ok(cols(db, 'mail_accounts').includes('proxy'), 'mail_accounts.proxy 没补上')
  assert.equal(currentVersion(db), MIGRATIONS[MIGRATIONS.length - 1].version)
})

test('迁移中途抛错：回滚该步、版本号停在上一步', () => {
  const db = new DatabaseSync(':memory:')
  const bad = [
    { version: 1, up(d: DatabaseSync) { d.exec('CREATE TABLE a (x TEXT)') } },
    { version: 2, up() { throw new Error('boom') } },
  ]
  assert.throws(() => migrate(db, bad), /boom/)
  assert.equal(currentVersion(db), 1)
  assert.ok(tables(db).includes('a'))
})

test('v3 库能够平滑升级到最新版，且具备 monitors 与 heartbeats', () => {
  const db = new DatabaseSync(':memory:')
  migrate(db, MIGRATIONS.slice(0, 3))
  assert.equal(currentVersion(db), 3)
  const to = migrate(db, MIGRATIONS)
  assert.equal(to, MIGRATIONS[MIGRATIONS.length - 1].version)
  const t = tables(db)
  assert.ok(t.includes('monitors'))
  assert.ok(t.includes('heartbeats'))
})

test('v4 库升级到 v5：attachments 补上 kind / storage / object_key / sha256，老行按图片 + 本地磁盘兜底', () => {
  // 手造一个 v4 时代的 attachments 表（没有新四列），插一行老数据再迁移
  const db = new DatabaseSync(':memory:')
  migrate(db, MIGRATIONS.slice(0, 4))
  db.exec('DROP TABLE attachments')
  db.exec(`CREATE TABLE attachments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    note_id INTEGER REFERENCES notes(id) ON DELETE SET NULL,
    mime TEXT NOT NULL,
    ext TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  )`)
  db.exec("INSERT INTO attachments (mime, ext, bytes, name, created_at) VALUES ('image/png', 'png', 12, 'old.png', '2026-10-26T00:00:00.000Z')")
  db.exec('PRAGMA user_version = 4')
  assert.ok(!cols(db, 'attachments').includes('kind'))

  assert.equal(migrate(db, MIGRATIONS), MIGRATIONS[MIGRATIONS.length - 1].version)
  const c = cols(db, 'attachments')
  for (const name of ['kind', 'storage', 'object_key', 'sha256']) assert.ok(c.includes(name), '缺列 ' + name)
  const row = db.prepare('SELECT kind, storage, object_key, sha256 FROM attachments').get() as any
  assert.equal(row.kind, 'image')
  assert.equal(row.storage, 'local')
  assert.equal(row.object_key, null)
  assert.equal(row.sha256, null)
})

test('v6 库升到 v7：按全部正文回填多对多关联并校正悬空 note_id，重复执行不改结果', () => {
  const db = new DatabaseSync(':memory:')
  migrate(db, MIGRATIONS.slice(0, 6))
  assert.equal(currentVersion(db), 6)
  const now = '2026-12-01T00:00:00.000Z'
  db.prepare(`INSERT INTO notes (content, created_at, updated_at) VALUES
    ('A 看图 ![](/api/attachments/1)', ?, ?),
    ('B 复制了同一张图 ![](/api/attachments/1)', ?, ?),
    ('C 引用孤儿 ![](/api/attachments/2)', ?, ?)`).run(now, now, now, now, now, now)
  // 老逻辑：表里只记了一个 note_id=1，note 2 / 3 的引用在正文里但没关联
  db.prepare(`INSERT INTO attachments (id, note_id, mime, ext, bytes, name, storage, created_at) VALUES
    (1, 1, 'image/png', 'png', 12, 'shared.png', 'local', ?),
    (2, NULL, 'image/png', 'png', 12, 'orphan.png', 'local', ?)`).run(now, now)
  // 造一条指向已删便签的悬空 note_id（真实旧库里 ON DELETE SET NULL 失效或历史遗留时会出现）
  db.exec('PRAGMA foreign_keys = OFF')
  db.prepare("INSERT INTO attachments (id, note_id, mime, ext, bytes, name, storage, created_at) VALUES (3, 999, 'image/png', 'png', 12, 'dangling.png', 'local', ?)").run(now)
  db.exec('PRAGMA foreign_keys = ON')

  assert.equal(migrate(db, MIGRATIONS), MIGRATIONS[MIGRATIONS.length - 1].version)
  const links = db.prepare('SELECT note_id, attachment_id FROM note_attachments ORDER BY attachment_id, note_id').all()
    .map((r: any) => ({ note_id: Number(r.note_id), attachment_id: Number(r.attachment_id) }))
  assert.deepEqual(links, [
    { note_id: 1, attachment_id: 1 },
    { note_id: 2, attachment_id: 1 },
    { note_id: 3, attachment_id: 2 },
  ])
  const att1 = db.prepare('SELECT note_id, orphaned_at FROM attachments WHERE id = 1').get() as any
  assert.equal(att1.note_id, 1)
  assert.equal(att1.orphaned_at, null)
  const att3 = db.prepare('SELECT note_id, orphaned_at FROM attachments WHERE id = 3').get() as any
  assert.equal(att3.note_id, null, '指向已不存在便签的 note_id 应被清掉')
  assert.notEqual(att3.orphaned_at, now, '历史无引用附件不得按 created_at 记孤儿起点')
  assert.ok(Math.abs(Date.now() - Date.parse(att3.orphaned_at)) < 60_000, '孤儿起点应是迁移当时的 now，享有完整 7 天宽限期')

  const snapshot = () => JSON.stringify({
    links: db.prepare('SELECT * FROM note_attachments ORDER BY note_id, attachment_id').all(),
    atts: db.prepare('SELECT id, note_id, orphaned_at FROM attachments ORDER BY id').all(),
  })
  const before = snapshot()
  assert.equal(migrate(db, MIGRATIONS), MIGRATIONS[MIGRATIONS.length - 1].version, '重复迁移应幂等')
  assert.equal(snapshot(), before)
})

test('v7 库升到 v8：心跳补实际出口三列，历史行留空显示未知', () => {
  const db = new DatabaseSync(':memory:')
  migrate(db, MIGRATIONS.slice(0, 7))
  assert.equal(currentVersion(db), 7)
  // 手造 v7 时代的 heartbeats 表（没有实际出口三列）
  db.exec('DROP TABLE heartbeats')
  db.exec(`CREATE TABLE heartbeats (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    monitor_id INTEGER NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
    status INTEGER NOT NULL,
    ping INTEGER,
    msg TEXT NOT NULL DEFAULT '',
    time TEXT NOT NULL,
    duration INTEGER NOT NULL DEFAULT 0,
    down_count INTEGER NOT NULL DEFAULT 0
  )`)
  assert.ok(!cols(db, 'heartbeats').includes('outbound_mode'))
  const now = '2026-12-25T03:00:00.000Z'
  const mid = db.prepare('INSERT INTO monitors (name, type, created_at, updated_at) VALUES (?, ?, ?, ?)').run('m', 'http', now, now).lastInsertRowid
  db.prepare('INSERT INTO heartbeats (monitor_id, status, time) VALUES (?, 1, ?)').run(mid, now)
  assert.equal(migrate(db, MIGRATIONS), MIGRATIONS[MIGRATIONS.length - 1].version)
  for (const name of ['outbound_mode', 'outbound_result', 'outbound_version']) {
    assert.ok(cols(db, 'heartbeats').includes(name), '缺列 ' + name)
  }
  const row = db.prepare('SELECT outbound_mode, outbound_result, outbound_version FROM heartbeats').get() as any
  assert.equal(row.outbound_mode, null)
  assert.equal(row.outbound_result, null)
  assert.equal(row.outbound_version, null)
})

test('v8 库升到 v9：assets 补上 idx_assets_expires_status 索引', () => {
  const db = new DatabaseSync(':memory:')
  migrate(db, MIGRATIONS.slice(0, 8))
  assert.equal(currentVersion(db), 8)
  const indexesBefore = db.prepare('PRAGMA index_list(assets)').all().map((r: any) => String(r.name))
  assert.ok(!indexesBefore.includes('idx_assets_expires_status'))

  assert.equal(migrate(db, MIGRATIONS.slice(0, 9)), 9)
  const indexesAfter = db.prepare('PRAGMA index_list(assets)').all().map((r: any) => String(r.name))
  assert.ok(indexesAfter.includes('idx_assets_expires_status'), '缺索引 idx_assets_expires_status')
})

test('v9 库升到 v10：monitors 补上 retry_interval（默认 5）与 show_msg（默认 0），重复执行幂等', () => {
  const db = new DatabaseSync(':memory:')
  migrate(db, MIGRATIONS.slice(0, 9))
  assert.equal(currentVersion(db), 9)
  // 手造 v9 时代的 monitors 表（没有 retry_interval / show_msg 两列）
  db.exec('PRAGMA foreign_keys = OFF')
  db.exec('DROP TABLE monitors')
  db.exec(`CREATE TABLE monitors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    group_name TEXT NOT NULL DEFAULT '',
    active INTEGER NOT NULL DEFAULT 1,
    interval INTEGER NOT NULL DEFAULT 60,
    timeout INTEGER NOT NULL DEFAULT 20,
    maxretries INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`)
  const now = '2026-12-25T12:00:00.000Z'
  db.prepare('INSERT INTO monitors (name, type, created_at, updated_at) VALUES (?, ?, ?, ?)').run('old-m', 'http', now, now)
  db.exec('PRAGMA foreign_keys = ON')
  assert.ok(!cols(db, 'monitors').includes('retry_interval'))
  assert.ok(!cols(db, 'monitors').includes('show_msg'))

  assert.equal(migrate(db, MIGRATIONS.slice(0, 10)), 10)
  assert.ok(cols(db, 'monitors').includes('retry_interval'))
  assert.ok(cols(db, 'monitors').includes('show_msg'))
  const row = db.prepare('SELECT retry_interval, show_msg FROM monitors WHERE name = ?').get('old-m') as any
  assert.equal(row.retry_interval, 5)
  assert.equal(row.show_msg, 0)

  // 重复执行幂等
  assert.equal(migrate(db, MIGRATIONS.slice(0, 10)), 10)
})

test('v10 → v11 保留旧资产，重复升级保留提醒和历史', () => {
  const db = new DatabaseSync(':memory:')
  migrate(db, MIGRATIONS.slice(0, 10))
  db.exec("INSERT INTO assets(name,kind,created_at,updated_at) VALUES ('old','other','a','a')")
  assert.equal(migrate(db, MIGRATIONS.slice(0, 11)), 11)
  db.exec("INSERT INTO renewal_reminders(asset_id,due) VALUES (1,'2026-01-01')")
  MIGRATIONS[10].up(db)
  assert.equal(migrate(db, MIGRATIONS.slice(0, 11)), 11)
  assert.equal(db.prepare('SELECT count(*) AS n FROM renewal_reminders').get()?.n, 1)
  assert.ok(cols(db, 'asset_renewals').includes('request_id'))
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  db.close()
})

test('v12 不替旧 Push 自动开启提醒，重复升级保留监视行', () => {
  const db = new DatabaseSync(':memory:')
  migrate(db, MIGRATIONS.slice(0, 11))
  db.exec("INSERT INTO monitors(name,type,created_at,updated_at) VALUES ('old','push','a','a')")
  assert.equal(migrate(db, MIGRATIONS.slice(0, 12)), 12)
  assert.equal(db.prepare('SELECT * FROM push_watch').get(), undefined)
  db.exec("INSERT INTO push_watch(monitor_id,armed_at) VALUES (1,'a')")
  MIGRATIONS[11].up(db)
  assert.equal(db.prepare('SELECT grace_s FROM push_watch').get()?.grace_s, 60)
  db.close()
})

test('v13 从旧心跳上界开始，重复升级保留游标与历史', () => {
  const db = new DatabaseSync(':memory:')
  migrate(db, MIGRATIONS.slice(0, 12))
  db.exec(`INSERT INTO monitors(name,type,created_at,updated_at) VALUES ('old','push','a','a');
    INSERT INTO heartbeats(monitor_id,status,time) VALUES (1,0,'a')`)
  assert.equal(migrate(db), MIGRATIONS.at(-1)!.version)
  const open = "INSERT INTO incidents(monitor_id,kind,opened_at,last_at) VALUES (1,'down','a','a')"
  db.exec(open)
  assert.throws(() => db.exec(open), /UNIQUE/)
  db.exec("UPDATE incidents SET ended_at='b', end_reason='paused'")
  db.exec(open)
  db.exec("INSERT INTO heartbeats(monitor_id,status,time) VALUES (1,1,'b')")
  MIGRATIONS[12].up(db)
  assert.equal(db.prepare('SELECT heartbeat_id FROM incident_cursor').get()?.heartbeat_id, 1)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM incidents').get()?.n, 2)
  db.close()
})
