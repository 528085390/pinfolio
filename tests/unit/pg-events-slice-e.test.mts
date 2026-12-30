import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { sliceEContract } from './events-slice-e-contract.mts'
import { localPgOnly } from './pg-availability.mts'

test('PG17 events Slice E contract, backup restore and sequence high-water', localPgOnly, async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'events-pg-e-'))
  process.env.PINBOARD_DATA = dataDir
  process.env.EVENT_WEBHOOK_WORKER = '0'
  process.env.ASSET_EXPIRY_SCAN = '0'
  t.after(() => {
    delete process.env.EVENT_WEBHOOK_WORKER
    delete process.env.ASSET_EXPIRY_SCAN
    rmSync(dataDir, { recursive: true, force: true })
  })

  const { createPgAppContainer } = await import('../../server/bootstrap/pg-container.js')
  const { createPgHonoApp } = await import('../../server/bootstrap/pg-app.js')
  const { withTempPgCluster, withTestPgSchema } = await import('../helpers/pg-test-harness.mts')
  const { collectPgBackup } = await import('../../server/contexts/backup/infrastructure/pg-backup-collect.js')
  const { restorePgBackup } = await import('../../server/contexts/backup/infrastructure/pg-backup-restore.js')
  const { PG_IDENTITY_TABLES } = await import('../../server/db/pg/verify-migration.js')
  const { Events } = await import('../../server/contexts/events/application/events.js')
  const { pgEvents } = await import('../../server/contexts/events/infrastructure/event-store.js')
  const { pgEventWebhooks } = await import('../../server/contexts/events/infrastructure/webhook-store.js')
  const { createEventRoute } = await import('../../server/contexts/events/interfaces/http/event-route.js')
  const { ownerHandler } = await import('../../server/contexts/identity/interfaces/http/agent-route.js')
  const { receiptHash } = await import('../../server/contexts/identity/domain/tokens.js')
  const { loadKey } = await import('../../server/secrets/key.js')

  await withTempPgCluster(config => withTestPgSchema(config, async pool => {
    const container = await createPgAppContainer({ pool, dataDir, testMode: true, ownsPool: false })
    try {
      const secretKey = loadKey(dataDir)
      const events = new Events(
        pgEvents(container.uow),
        receiptHash,
        () => secretKey.toString('hex'),
        pgEventWebhooks(container.uow, { getKey: () => secretKey, allowInsecureLoopback: true }),
        true,
      )
      const app = createPgHonoApp({
        ...container,
        identity: {
          ...container.identity,
          events,
          eventRoute: createEventRoute(events, ownerHandler(container.identity.useCases, () => null)),
        },
      })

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
          await pool.query(
            "UPDATE event_webhook_deliveries SET next_attempt_at='2000-01-01T00:00:00.000Z' WHERE subscription_id=$1 AND status='pending'",
            [subId],
          )
        },
        expirePrevSecret: async (subId) => {
          await pool.query(
            "UPDATE event_webhook_subscriptions SET prev_secret_expires_at='2000-01-01T00:00:00.000Z' WHERE id=$1",
            [subId],
          )
        },
        setExpiredInFlight: async (delId) => {
          await pool.query(
            "UPDATE event_webhook_deliveries SET status='in_flight', attempt_no=1, leased_until='2000-01-01T00:00:00.000Z' WHERE id=$1",
            [delId],
          )
        },
        getSecretCount: async () => {
          const r = await pool.query<{ n: string }>("SELECT COUNT(*) AS n FROM event_webhook_subscriptions WHERE secret_enc LIKE 'enc:v1:%'")
          return Number(r.rows[0]!.n)
        },
        legacyCheck: async () => {
          await pool.query("INSERT INTO notification_channels(kind,enabled,events,target,gap,retries,timeout) VALUES ('webhook',0,',down,','enc:v1:old',30,3,10)")
          const r = await pool.query<{ n: string }>('SELECT COUNT(*) AS n FROM notification_channels')
          assert.ok(Number(r.rows[0]!.n) >= 1)
        },
      })

      // PG backup & restore verification into a fresh schema
      const archive = await collectPgBackup({ pool, dataDir, outputDir: dataDir, date: new Date(), instanceId: 'test-e' })
      await withTestPgSchema(config, async dest => {
        const report = await restorePgBackup({ pool: dest, file: archive.file })
        assert.equal(report.ok, true)
        assert.equal(report.sequencesCalibrated.length, PG_IDENTITY_TABLES.length)
        const srcCount = Number((await pool.query<{ n: string }>('SELECT COUNT(*) AS n FROM event_webhook_deliveries')).rows[0]!.n)
        const dstCount = Number((await dest.query<{ n: string }>('SELECT COUNT(*) AS n FROM event_webhook_deliveries')).rows[0]!.n)
        assert.equal(dstCount, srcCount)
        const srcRuns = Number((await pool.query<{ n: string }>('SELECT COUNT(*) AS n FROM backup_runs')).rows[0]!.n)
        const dstRuns = Number((await dest.query<{ n: string }>('SELECT COUNT(*) AS n FROM backup_runs')).rows[0]!.n)
        assert.equal(dstRuns, srcRuns)
      })
    } finally {
      await container.stopBackground()
    }
  }))
})

test('SQLite v22 deleted tail rows preserve sequence high-water marks on PG migration', localPgOnly, async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'events-mig-v22-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const sqlitePath = join(dataDir, 'pinboard.db')
  const { migrate } = await import('../../server/migrations.js')
  const { migrateSqliteToPg } = await import('../../server/db/pg/migrate-from-sqlite.js')
  const { withTempPgCluster, withTestPgSchema } = await import('../helpers/pg-test-harness.mts')

  const db = new DatabaseSync(sqlitePath)
  migrate(db)
  assert.equal(Number(db.prepare('PRAGMA user_version').get()?.user_version), 28)
  db.exec(`INSERT INTO resource_relations(id,from_kind,from_id,to_kind,to_id,relation_type,created_at)
    VALUES (80,'note','1','service','abc','related','2026-12-28T00:00:00Z'),
           (90,'note','1','service','xyz','related','2026-12-28T00:00:00Z');
    DELETE FROM resource_relations WHERE id=90;`)
  db.prepare("INSERT INTO backup_runs(id,run_key,trigger,status,started_at) VALUES (50,'old-run','manual','succeeded','2026-12-28T00:00:00Z')").run()
  db.prepare('DELETE FROM backup_runs WHERE id=50').run()
  db.prepare("INSERT INTO host_alert_rules(id,host_id,metric,threshold,recover_threshold,created_at,updated_at) VALUES (60,'h1','cpu_pct',90,80,'2026-12-28T00:00:00Z','2026-12-28T00:00:00Z')").run()
  db.prepare('DELETE FROM host_alert_rules WHERE id=60').run()
  db.prepare("INSERT INTO event_webhook_subscriptions(id,name,url,secret_enc,secret_fingerprint,created_at,updated_at) VALUES (70,'old','https://example.com/h','enc:v1:x','fp-x','2026-12-28T00:00:00Z','2026-12-28T00:00:00Z')").run()
  db.prepare('DELETE FROM event_webhook_subscriptions WHERE id=70').run()
  // Also verify v22 inbox_attachments & inbox_enrichments migrate cleanly with high-water marks
  db.prepare("INSERT INTO inbox_items(id,title,content,source_type,content_fingerprint,space_key,created_by_kind,created_by_id,created_by_name,captured_at,updated_at) VALUES (80,'t','c','text','fp-hw','owner','owner','owner','owner','2026-12-28T00:00:00Z','2026-12-28T00:00:00Z')").run()
  db.prepare("INSERT INTO attachments(id,kind,mime,ext,bytes,name,storage,created_at) VALUES (81,'file','text/plain','txt',4,'a.txt','local','2026-12-28T00:00:00Z')").run()
  db.prepare("INSERT INTO inbox_attachments(id,item_id,attachment_id,role,state,name,mime,kind,bytes,extract_status,created_at) VALUES (82,80,81,'document','staging','a.txt','text/plain','file',4,'none','2026-12-28T00:00:00Z')").run()
  db.prepare('DELETE FROM inbox_attachments WHERE id=82').run()
  db.prepare("INSERT INTO inbox_enrichments(id,item_id,input_version,content_hash,mode,provider_fingerprint,status,created_at,updated_at) VALUES (83,80,1,'hash','rules','local-rules-v1','succeeded','2026-12-28T00:00:00Z','2026-12-28T00:00:00Z')").run()
  db.prepare('DELETE FROM inbox_enrichments WHERE id=83').run()
  db.close()

  await withTempPgCluster(config => withTestPgSchema(config, async pool => {
    const res = await migrateSqliteToPg({ sqlitePath, dataDir, pool, truncateTarget: true })
    assert.deepEqual((await pool.query('SELECT to_id FROM resource_relations')).rows, [{ to_id: 'abc' }])
    assert.ok(Number((await pool.query("SELECT nextval(pg_get_serial_sequence('resource_relations','id')) AS n")).rows[0].n) > 90)
    assert.ok(res.sequencesCalibrated.includes('backup_runs'))
    assert.ok(res.sequencesCalibrated.includes('host_alert_rules'))
    assert.ok(res.sequencesCalibrated.includes('event_webhook_subscriptions'))
    assert.ok(res.sequencesCalibrated.includes('inbox_attachments'))
    assert.ok(res.sequencesCalibrated.includes('inbox_enrichments'))
    const rRun = await pool.query<{ id: string }>("INSERT INTO backup_runs(run_key,trigger,status,started_at) VALUES ('new-run','manual','succeeded',NOW()) RETURNING id")
    assert.ok(Number(rRun.rows[0]!.id) > 50)
    const rRule = await pool.query<{ id: string }>("INSERT INTO host_alert_rules(host_id,metric,threshold,recover_threshold,created_at,updated_at) VALUES ('h2','cpu_pct',90,80,NOW(),NOW()) RETURNING id")
    assert.ok(Number(rRule.rows[0]!.id) > 60)
    const rSub = await pool.query<{ id: string }>("INSERT INTO event_webhook_subscriptions(name,url,secret_enc,secret_fingerprint,created_at,updated_at) VALUES ('new','https://example.com/n','enc:v1:y','fp-y',NOW(),NOW()) RETURNING id")
    assert.ok(Number(rSub.rows[0]!.id) > 70)
    const rAtt = await pool.query<{ id: string }>("INSERT INTO inbox_attachments(item_id,attachment_id,role,state,name,mime,kind,bytes,extract_status,created_at) VALUES (80,81,'document','staging','b.txt','text/plain','file',4,'none',NOW()) RETURNING id")
    assert.ok(Number(rAtt.rows[0]!.id) > 82)
    const rEnr = await pool.query<{ id: string }>("INSERT INTO inbox_enrichments(item_id,input_version,content_hash,mode,provider_fingerprint,status,created_at,updated_at) VALUES (80,1,'hash2','rules','local-rules-v1','succeeded',NOW(),NOW()) RETURNING id")
    assert.ok(Number(rEnr.rows[0]!.id) > 83)
  }))
})
