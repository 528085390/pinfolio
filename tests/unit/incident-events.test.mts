import { reviewContent } from '../../server/contexts/monitoring/domain/review-draft.js'
import { SqliteIncidents } from '../../server/contexts/monitoring/infrastructure/sqlite-incidents.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { initMonitorTables, MonitorStore } from '../../server/contexts/monitoring/infrastructure/sqlite-monitor-repository.js'

test('SQLite 故障游标补偿、重入、结束原因与断报独立性', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  initMonitorTables(db)
  const store = new MonitorStore(db)
  const id = store.insertMonitor({ type: 'push', name: 'job' })
  function beat(status: number) {
    store.recordHeartbeat({ status, monitor_id: id, time: new Date().toISOString(), ping: null,
      msg: 'private', down_count: 0, duration: 0 })
  }
  const rows = () => db.prepare('SELECT * FROM incidents ORDER BY id').all()
  beat(2)
  store.projectBeat(id)
  assert.equal(rows().length, 0)
  beat(0)
  beat(2)
  beat(0)
  initMonitorTables(db)
  store.reconcileIncidents()
  store.projectBeat(id)
  assert.equal(rows()[0].occurrences, 2)
  beat(3)
  beat(0)
  beat(1)
  beat(0)
  store.configureWatch(id, 0)
  db.exec("UPDATE push_watch SET missing_since=armed_at")
  store.reconcileIncidents()
  store.reconcileIncidents()
  store.configureWatch(id, null)
  store.setActive(id, false)
  store.setActive(id, true)
  beat(0)
  store.deleteMonitor(id)
  assert.deepEqual(rows().map(r => r.end_reason), ['maintenance', 'recovered', 'paused', 'reconfigured', 'deleted'])
  assert.equal(db.prepare('SELECT * FROM incident_cursor').get(), undefined)
})

test('复盘只接受纯文本，拒绝消息字段、凭据、URL 与附件路径', () => {
  for (const content of ['raw message: hello', 'msg=raw', 'rawMessage leak', '私钥 abc', '密码 abc', 'api_key:abc', 'pb_push_xyz',
    'Authorization: Bearer abc', 'https://example.org/a', 'ftp://x', '/api/attachments/1', 'Ｔｏｋｅｎ=xyz']) {
    assert.throws(() => reviewContent({ content }), { code: 'unsafe_draft' })
  }
  assert.throws(() => reviewContent({ content: 'ok', msg: 'hello' }), { code: 'unsafe_draft' })
  assert.equal(reviewContent({ content: 'Restart task-runner' }), 'Restart task-runner')
  assert.equal(reviewContent({ content: ' 修复了定时任务 ' }), '修复了定时任务')
})

test('SQLite 复盘回链失败回滚，重复确认只写一条便签', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  initMonitorTables(db)
  db.exec(`INSERT INTO incidents(monitor_id,kind,opened_at,last_at) VALUES(1,'down','a','a');
    CREATE TRIGGER reject_note BEFORE UPDATE ON incidents BEGIN SELECT RAISE(ABORT, 'rollback'); END`)
  const repo = new SqliteIncidents(db, content => Number(db.prepare(
    "INSERT INTO notes(content,created_at,updated_at) VALUES (?,'a','a')").run(content).lastInsertRowid))
  assert.throws(() => repo.confirm(1, 'summary'), /rollback/)
  assert.equal(db.prepare('SELECT * FROM notes').get(), undefined)
  db.exec('DROP TRIGGER reject_note')
  assert.equal(repo.confirm(1, 'summary'), repo.confirm(1, 'repeat'))
  assert.equal(repo.detail(1)?.content, 'summary')
})

test('SQLite 复盘规范化后校验、匹配心跳并保留正文段落', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  initMonitorTables(db)
  db.exec("INSERT INTO monitors(name,type,created_at,updated_at) VALUES('job','push','a','a')")
  db.exec("INSERT INTO incidents(monitor_id,kind,opened_at,last_at) VALUES(1,'down','a','a')")
  db.prepare("INSERT INTO heartbeats(monitor_id,status,time,msg) VALUES(1,0,'a',?)")
    .run('ＤＡＴＡ\u200bＢＡＳＥ   unavailable')
  const repo = new SqliteIncidents(db, () => assert.fail('unsafe draft reached note writer'))
  for (const content of ['Database\nunavailable', '复盘 ＤＡＴＡＢＡＳＥ\u2060  unavailable']) {
    assert.throws(() => repo.confirm(1, reviewContent({ content })), { code: 'unsafe_draft' })
  }
  assert.equal(reviewContent({ content: '  Ａ\u200bＢ\nＣ  ' }), 'AB\nC')
  assert.throws(() => reviewContent({ content: '\u200b' }))
  assert.throws(() => reviewContent({ content: 'ﬃ'.repeat(1500) }))
})
