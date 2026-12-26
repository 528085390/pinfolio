import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { MonitorEngine } from '../../server/contexts/monitoring/application/monitor-engine.js'
import { MonitorsUseCases } from '../../server/contexts/monitoring/application/monitoring-use-cases.js'
import { generatePushToken, hashPushToken } from '../../server/contexts/monitoring/domain/push.js'
import { parseStandalone } from '../../server/contexts/monitoring/domain/standalone.js'
import { FileMonitorMetadataAdapter } from '../../server/contexts/monitoring/infrastructure/config-files.js'
import { DefaultMonitorProbeAdapter } from '../../server/contexts/monitoring/infrastructure/probes/index.js'
import { initMonitorTables, MonitorStore } from '../../server/contexts/monitoring/infrastructure/sqlite-monitor-repository.js'
import { createMonitorsRouteFromUseCases } from '../../server/contexts/monitoring/interfaces/http/monitors-route.js'

test('ordinary labels may mention the Push prefix, URLs cannot target Push or contain credentials', () => {
  const input = { type: 'push', name: 'pb_push_job', group: 'pb_push_team', description: 'prefix pb_push_' }
  const { row } = parseStandalone(input)
  assert.deepEqual([row.name, row.group_name, row.description], [input.name, input.group, input.description])
  for (const path of ['/api/push/test', '/%61pi/push/test', '/pb_push_job', '/?key=pb%5Fpush_job']) {
    assert.throws(() => parseStandalone({ type: 'http', url: 'https://example.org' + path }, true))
  }
})

test('SQLite serializes simultaneous standalone creates and maps duplicates to 409', async t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  initMonitorTables(db)
  const store = new MonitorStore(db)
  const app = createMonitorsRouteFromUseCases(new MonitorsUseCases({
    store, engine: new MonitorEngine({ store, probe: new DefaultMonitorProbeAdapter() }),
    metadata: new FileMonitorMetadataAdapter(),
    backup: { backupBeforeDelete: () => null, refreshSnapshot() {} },
  }))
  const create = (name: string) => app.request('/', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'push', name }),
  })
  const results = await Promise.all([create('job'), create(' job '), create('job')])
  assert.deepEqual(results.map(r => r.status).sort(), [201, 409, 409])
  assert.equal(store.getAllMonitors().length, 1)
  assert.equal(db.prepare('SELECT count(*) n FROM push_watch').get()?.n, 1)
})

test('SQLite rolls back both standalone create and heartbeat if the watch write fails', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  initMonitorTables(db)
  const store = new MonitorStore(db)
  const { row } = parseStandalone({ type: 'push', name: 'job' })
  const token = generatePushToken()
  row.push_token = hashPushToken(token)
  db.exec(`CREATE TRIGGER reject_create BEFORE INSERT ON push_watch
    BEGIN SELECT RAISE(ABORT, 'create failed'); END`)
  assert.throws(() => store.createStandalone(row, 60), /create failed/)
  assert.equal(store.getAllMonitors().length, 0)
  assert.equal(db.isTransaction, false)
  db.exec('DROP TRIGGER reject_create')
  const saved = store.createStandalone(row, 60)
  assert.ok(saved)
  db.exec(`UPDATE push_watch SET missing_since = armed_at, notified_at = armed_at;
    CREATE TRIGGER reject_update BEFORE UPDATE ON push_watch
    BEGIN SELECT RAISE(ABORT, 'receive failed'); END`)
  const before = db.prepare('SELECT * FROM push_watch').get()
  assert.throws(() => store.receivePush({
    monitor_id: saved.id, status: 1, ping: null, time: new Date().toISOString(),
    duration: 0, msg: 'ok', down_count: 0,
  }, token), /receive failed/)
  assert.equal(db.isTransaction, false)
  assert.equal(db.prepare('SELECT count(*) n FROM heartbeats').get()?.n, 0)
  assert.deepEqual(db.prepare('SELECT * FROM push_watch').get(), before)
})
