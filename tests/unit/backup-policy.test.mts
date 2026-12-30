import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { backupOverview } from '../../server/contexts/backup/application/backup-status.js'
import { msUntilBackup, pgKeepCount } from '../../server/contexts/backup/domain/core.js'
import { Scheduler } from '../../server/shared/infrastructure/scheduler.js'
import { localPgOnly } from './pg-availability.mts'

test('两库按本地整点调度，PG 不再叠加启动后 24 小时的 interval', async t => {
  process.env.BACKUP_HOUR = '22'
  const now = new Date(2026, 10, 20, 21, 59)
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now })
  const scheduler = new Scheduler()
  const day = 86_400_000
  let runs = 0
  scheduler.register({ name: 'backup', intervalMs: day, nextDelayMs: msUntilBackup, run() { runs++ } })
  scheduler.start()
  scheduler.start()
  t.mock.timers.tick(59_999)
  await setImmediate()
  assert.equal(runs, 0)
  t.mock.timers.tick(1)
  await setImmediate()
  assert.equal(runs, 1)
  t.mock.timers.tick(day - 1)
  await setImmediate()
  assert.equal(runs, 1)
  t.mock.timers.tick(1)
  await setImmediate()
  assert.equal(runs, 2)
  await scheduler.stop()
  t.mock.timers.tick(day)
  await setImmediate()
  assert.equal(runs, 2)
})

test('无效份数、关闭计划和关闭本机写包分别显示实际策略', () => {
  process.env.BACKUP_HOUR = '24'
  process.env.BACKUP = 'off'
  process.env.BACKUP_KEEP = '0'
  const empty = { state: null, lastSuccess: null, lastFailure: null }
  const sqlite = backupOverview('sqlite', empty, () => [], 0.5)
  assert.equal(sqlite.schedule.hour, 3)
  assert.equal(sqlite.schedule.enabled, false)
  assert.equal(sqlite.local.enabled, true)
  assert.deepEqual(sqlite.retention, { keep: null, onLocalSuccess: false })
  process.env.BACKUP = '0'
  const pg = backupOverview('postgresql', empty, () => [], pgKeepCount())
  assert.equal(pg.local.enabled, false)
  assert.equal(pg.schedule.enabled, false)
  assert.deepEqual(pg.retention, { keep: 14, onLocalSuccess: false })
})

test('PG17 手动与定时备份共用保留策略，失败记录与事件一致且不清理', localPgOnly, async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'backup-policy-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const dir = join(dataDir, 'backups')
  Object.assign(process.env, { PINBOARD_DATA: dataDir, BACKUP_DIR: dir, BACKUP: '1', BACKUP_HOUR: '22', BACKUP_KEEP: '2' })
  const { createPgAppContainer } = await import('../../server/bootstrap/pg-container.js')
  const { withTempPgCluster, withTestPgSchema } = await import('../helpers/pg-test-harness.mts')
  await withTempPgCluster(config => withTestPgSchema(config, async pool => {
    const app = await createPgAppContainer({ pool, dataDir, testMode: true, ownsPool: false })
    try {
      const api = app.backup.route
      const status = async () => (await api.request('/')).json()
      const post = (only: string) => api.request('/run', { method: 'POST', body: JSON.stringify({ only }) })
      assert.equal((await status()).local.state, null)
      assert.equal((await post('remote')).status, 501)
      assert.equal((await api.request('/remote/test', { method: 'POST' })).status, 501)
      assert.equal((await status()).local.state, null)
      mkdirSync(dir)
      const old = 'pinfolio-20010101-0000.tar.gz'
      const custom = 'custom.tar.gz'
      for (const file of [old, custom, 'pre-migrate.db']) writeFileSync(join(dir, file), 'keep')
      assert.equal((await post('local')).status, 200)
      assert.ok(readdirSync(dir).includes(old))
      assert.equal(await app.scheduler.runNow('pg_backup'), true)
      const after = await status()
      assert.equal(after.backend, 'postgresql')
      assert.equal(after.schedule.hour, 22)
      assert.equal(after.local.count, 3)
      assert.equal(after.local.state.ok, true)
      assert.equal(readdirSync(dir).includes(old), false)
      assert.ok(readdirSync(dir).includes(custom))
      assert.ok(readdirSync(dir).includes('pre-migrate.db'))
      const blocker = join(dataDir, 'uploads')
      writeFileSync(blocker, 'not a directory')
      writeFileSync(join(dir, old), 'protected')
      const before = readdirSync(dir)
      assert.equal((await post('local')).status, 500)
      assert.deepEqual(readdirSync(dir), before)
      const failed = await status()
      assert.deepEqual(failed.local.lastSuccess, after.local.state)
      assert.equal(failed.local.state.ok, false)
      assert.deepEqual(failed.local.lastFailure, failed.local.state)
      const run = (await pool.query<{ event_emitted: boolean; error_summary: string; started_at: Date }>(
        'SELECT event_emitted,error_summary,started_at FROM backup_runs WHERE run_key=$1', [failed.local.state.runKey],
      )).rows[0]
      assert.equal(run.event_emitted, true)
      assert.equal(run.error_summary, failed.local.state.error)
      assert.equal(new Date(run.started_at).toISOString(), failed.local.state.at)
      process.env.BACKUP = '0'
      assert.equal((await post('local')).status, 409)
      assert.deepEqual((await status()).local.state, failed.local.state)
    } finally { await app.close() }
  }))
})
