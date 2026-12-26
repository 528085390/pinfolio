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
