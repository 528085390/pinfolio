import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, backup } from 'node:sqlite'
import { Hono } from 'hono'
import { sliceEContract } from './events-slice-e-contract.mts'

test('SQLite events Slice E contract and v19->v21 migration', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'events-sqlite-e-'))
  process.env.PINBOARD_DATA = dataDir
  process.env.PINBOARD_TEST_MODE = '1'
  process.env.EVENT_WEBHOOK_WORKER = '0'
  process.env.ASSET_EXPIRY_SCAN = '0'
  t.after(() => {
    delete process.env.EVENT_WEBHOOK_WORKER
    delete process.env.ASSET_EXPIRY_SCAN
    try { db.close() } catch { /* ignore */ }
    try { rmSync(dataDir, { recursive: true, force: true }) } catch { /* ignore */ }
  })

  // Test v19 -> v20 upgrade via backup into DB_PATH
  const { MIGRATIONS, migrate } = await import('../../server/migrations.js')
  const { DB_PATH } = await import('../../server/shared/infrastructure/paths.js')
  const old = new DatabaseSync(':memory:')
  migrate(old, MIGRATIONS.filter(m => m.version <= 19))
  assert.equal(Number(old.prepare('PRAGMA user_version').get()?.user_version), 19)
  await backup(old, DB_PATH)
  old.close()

  const { db, withTransaction } = await import('../../server/db.js')
  assert.equal(Number(db.prepare('PRAGMA user_version').get()?.user_version), 27)
  const assetCols = (db.prepare('PRAGMA table_info(assets)').all() as Array<{ name: string }>).map(c => c.name)
  assert.ok(assetCols.includes('deadline_revision'))

  const { createApp, container } = await import('../../server/app.js')
  const { loadKey } = await import('../../server/secrets/key.js')
  const { receiptHash } = await import('../../server/contexts/identity/domain/tokens.js')
  const { ownerHandler } = await import('../../server/contexts/identity/interfaces/http/agent-route.js')
  const { Events } = await import('../../server/contexts/events/application/events.js')
  const { sqliteEvents } = await import('../../server/contexts/events/infrastructure/event-store.js')
  const { sqliteEventWebhooks } = await import('../../server/contexts/events/infrastructure/webhook-store.js')
  const { createEventRoute } = await import('../../server/contexts/events/interfaces/http/event-route.js')

  const exec = (sql: string, args: Array<string | number | boolean | null>) =>
    db.prepare(sql).all(...args.map(v => typeof v === 'boolean' ? Number(v) : v)) as Array<Record<string, unknown>>

  const events = new Events(
    sqliteEvents(exec, withTransaction),
    receiptHash,
    () => loadKey(dataDir).toString('hex'),
    sqliteEventWebhooks(exec, withTransaction, { getKey: () => loadKey(dataDir), allowInsecureLoopback: true }),
    true,
  )

  const baseApp = createApp()
  const app = new Hono()
  app.route('/api/events', createEventRoute(events, ownerHandler(container.identity.useCases, () => null)))
  app.route('/', baseApp)

  await sliceEContract(app, {
    events,
    createAsset: async (name, expiresAt, status = 'active') => {
      const a = await container.assets.assetsUseCases.createAsset({ name, kind: 'domain', status, expiresAt })
      return a.id
    },
    updateAssetExpiry: async (id, expiresAt) => {
      const cur = await container.assets.assetsUseCases.getAssetDetail(id)
      await container.assets.assetsUseCases.updateAsset(id, { ...cur, expiresAt })
    },
    advanceDuePending: async (subId) => {
      db.prepare("UPDATE event_webhook_deliveries SET next_attempt_at='2000-01-01T00:00:00.000Z' WHERE subscription_id=? AND status='pending'").run(subId)
    },
    expirePrevSecret: async (subId) => {
      db.prepare("UPDATE event_webhook_subscriptions SET prev_secret_expires_at='2000-01-01T00:00:00.000Z' WHERE id=?").run(subId)
    },
    setExpiredInFlight: async (delId) => {
      db.prepare("UPDATE event_webhook_deliveries SET status='in_flight', attempt_no=1, leased_until='2000-01-01T00:00:00.000Z' WHERE id=?").run(delId)
    },
    getSecretCount: async () => {
      const r = db.prepare("SELECT COUNT(*) AS n FROM event_webhook_subscriptions WHERE secret_enc LIKE 'enc:v1:%'").get() as { n: number }
      return Number(r.n)
    },
    legacyCheck: async () => {
      db.prepare("INSERT INTO notification_channels(kind,enabled,events,target,gap,retries,timeout) VALUES ('webhook',0,',down,','enc:v1:old',30,3,10)").run()
      const r = db.prepare('SELECT COUNT(*) AS n FROM notification_channels').get() as { n: number }
      assert.ok(Number(r.n) >= 1)
    },
  })

  // P1-1 / P2-2: Verify server/backup/run.ts records backup_runs with trigger='scheduled' & 'cli' and emits backup.failed on error
  const { runBackup } = await import('../../server/backup/run.js')
  const { writeFileSync } = await import('node:fs')
  const backupDirPath = join(dataDir, 'backups')
  rmSync(backupDirPath, { recursive: true, force: true })
  writeFileSync(backupDirPath, 'blocker')
  const rSched = await runBackup(db, { only: 'local', trigger: 'scheduled' })
  assert.equal(rSched.local?.ok, false)
  const rCli = await runBackup(db, { only: 'local', trigger: 'cli' })
  assert.equal(rCli.local?.ok, false)
  const runs = db.prepare("SELECT trigger, status, event_emitted FROM backup_runs WHERE run_key LIKE 'backup-%' ORDER BY id ASC").all() as Array<{ trigger: string; status: string; event_emitted: number }>
  assert.deepEqual(runs.map(r => [r.trigger, r.status, r.event_emitted]), [
    ['scheduled', 'failed', 1],
    ['cli', 'failed', 1],
  ])
})
