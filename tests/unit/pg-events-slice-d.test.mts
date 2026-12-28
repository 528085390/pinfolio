import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sliceDContract } from './events-slice-d-contract.mts'
import { localPgOnly } from './pg-availability.mts'

test('PG17 events Slice D contract, interleaved tx order, and backup restore', localPgOnly, async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'events-pg-d-'))
  process.env.PINBOARD_DATA = dataDir
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const { createPgAppContainer } = await import('../../server/bootstrap/pg-container.js')
  const { createPgHonoApp } = await import('../../server/bootstrap/pg-app.js')
  const { withTempPgCluster, withTestPgSchema } = await import('../helpers/pg-test-harness.mts')
  const { collectPgBackup } = await import('../../server/contexts/backup/infrastructure/pg-backup-collect.js')
  const { restorePgBackup } = await import('../../server/contexts/backup/infrastructure/pg-backup-restore.js')
  const { PG_IDENTITY_TABLES } = await import('../../server/db/pg/verify-migration.js')
  const { publishEventInPgTx } = await import('../../server/contexts/events/infrastructure/event-store.js')

  await withTempPgCluster(config => withTestPgSchema(config, async pool => {
    const opts = { dataDir, testMode: true, ownsPool: false }
    const container = await createPgAppContainer({ pool, ...opts })
    try {
      const app = createPgHonoApp(container)
      const { legacy, openedEv } = await sliceDContract(
        app,
        async q => (await pool.query(q)).rows,
        {
          pg: true,
          createMonitor: async name => container.monitoring.store.insertMonitor({ name, type: 'http', url: 'https://example.com', active: 1 }),
          triggerIncident: async (monitorId, status, timeIso) => {
            await container.monitoring.store.recordHeartbeat({
              monitor_id: monitorId, status, ping: 10, msg: '', time: timeIso, duration: 10, down_count: status === 0 ? 1 : 0,
              outbound_mode: null, outbound_result: null, outbound_version: null,
            })
            await container.monitoring.store.projectBeat(monitorId)
          },
          scanOverdue: async nowIso => container.identity.events.scanOverdueTasks(nowIso),
          setRetentionFloor: async seq => { await pool.query('UPDATE event_publish_state SET retention_floor_seq=$1 WHERE id=1', [seq]) },
          publishRaw: async input => container.uow.withTransaction(tx => publishEventInPgTx(tx, input)),
        },
      )

      // Real 2-connection interleaved transaction test:
      // TX A allocates publish_seq and holds uncommitted for 150ms;
      // TX B tries to allocate concurrently and blocks until TX A commits!
      const order: string[] = []
      const txA = pool.withClient(async cA => {
        await cA.query('BEGIN')
        const r = await publishEventInPgTx(cA, {
          type: 'monitor.incident.opened', source: 'monitor', sourceKey: 'interleave:A',
          resourceKind: 'monitor', resourceId: '1', occurredAt: '2026-12-28T00:00:00Z',
          severity: 'warning', summary: 'TX A', payload: {},
        })
        await new Promise(res => setTimeout(res, 150))
        await cA.query('COMMIT')
        order.push('A:' + r.publishSeq)
        return r.publishSeq
      })
      await new Promise(res => setTimeout(res, 30))
      const txB = pool.withClient(async cB => {
        await cB.query('BEGIN')
        const r = await publishEventInPgTx(cB, {
          type: 'monitor.incident.opened', source: 'monitor', sourceKey: 'interleave:B',
          resourceKind: 'monitor', resourceId: '1', occurredAt: '2026-12-28T00:00:00Z',
          severity: 'warning', summary: 'TX B', payload: {},
        })
        await cB.query('COMMIT')
        order.push('B:' + r.publishSeq)
        return r.publishSeq
      })
      const [seqA, seqB] = await Promise.all([txA, txB])
      assert.ok(seqA < seqB, `TX A (${seqA}) must commit with lower publish_seq than TX B (${seqB})`)
      assert.deepEqual(order, [`A:${seqA}`, `B:${seqB}`])

      // Backup & restore verification into a fresh schema
      const archive = await collectPgBackup({ pool, dataDir, outputDir: dataDir, date: new Date(), instanceId: 'test-d' })
      await withTestPgSchema(config, async dest => {
        const report = await restorePgBackup({ pool: dest, file: archive.file })
        assert.ok(report.ok, JSON.stringify(report.errors))
        assert.equal(report.sequencesCalibrated.length, PG_IDENTITY_TABLES.length)
        for (const table of ['event_publish_state', 'domain_events', 'event_handlings', 'event_task_links', 'event_subscriptions', 'event_checkpoints']) {
          const q = `SELECT * FROM ${table} ORDER BY 1`
          assert.deepEqual((await dest.query(q)).rows, (await pool.query(q)).rows)
        }
        // Restored legacy token still cannot read events
        const copy = await createPgAppContainer({ pool: dest, ...opts })
        try {
          const res = await createPgHonoApp(copy).request(`/api/agent/events/${openedEv.id}`, {
            headers: { Authorization: 'Bearer ' + legacy.token },
          })
          assert.equal(res.status, 403)
        } finally { await copy.close() }
      })
    } finally { await container.close() }
  }))
})

test('SQLite v19 deleted tail rows preserve sequence high-water marks on PG migration', localPgOnly, async t => {
  const { DatabaseSync } = await import('node:sqlite')
  const { migrate, MIGRATIONS } = await import('../../server/migrations.js')
  const { migrateSqliteToPg } = await import('../../server/db/pg/migrate-from-sqlite.js')
  const { withTempPgCluster, withTestPgSchema } = await import('../helpers/pg-test-harness.mts')

  const dataDir = mkdtempSync(join(tmpdir(), 'events-mig-v19-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const sqlitePath = join(dataDir, 'pinboard.db')
  const sqlite = new DatabaseSync(sqlitePath)
  migrate(sqlite, MIGRATIONS)
  const now = new Date().toISOString()
  sqlite.exec(`
    UPDATE event_publish_state SET last_seq=42, retention_floor_seq=5 WHERE id=1;
    INSERT INTO tasks(id,title,created_by_kind,created_by_id,created_at,updated_at) VALUES (60,'t','owner','owner','${now}','${now}');
    INSERT INTO domain_events(id,publish_seq,type,source,source_key,resource_kind,resource_id,occurred_at,recorded_at,severity,summary,payload_json)
      VALUES (120,42,'task.overdue','task','task:overdue:60:r1:overdue','task','60','${now}','${now}','warning','s','{}');
    INSERT INTO event_task_links(id,event_id,task_id,dedup_key,created_by_actor,created_at)
      VALUES (130,120,60,'event:120:create_task:owner','owner','${now}');
    INSERT INTO event_subscriptions(id,owner_type,name,created_at,updated_at)
      VALUES (140,'owner','s','${now}','${now}');
    UPDATE sqlite_sequence SET seq=120 WHERE name='domain_events';
    UPDATE sqlite_sequence SET seq=130 WHERE name='event_task_links';
    UPDATE sqlite_sequence SET seq=140 WHERE name='event_subscriptions';
    DELETE FROM event_task_links;
    DELETE FROM domain_events;
    DELETE FROM event_subscriptions;
  `)
  sqlite.close()

  await withTempPgCluster(config => withTestPgSchema(config, async pool => {
    const res = await migrateSqliteToPg({ sqlitePath, dataDir, pool })
    assert.ok(res.sequencesCalibrated.includes('domain_events'))
    const st = await pool.query<{ last_seq: string; retention_floor_seq: string }>('SELECT last_seq, retention_floor_seq FROM event_publish_state WHERE id=1')
    assert.equal(Number(st.rows[0].last_seq), 42)
    assert.equal(Number(st.rows[0].retention_floor_seq), 5)
    const ev = await pool.query<{ id: string }>(
      `INSERT INTO domain_events(publish_seq,type,source,source_key,resource_kind,resource_id,occurred_at,recorded_at,severity,summary,payload_json)
       VALUES (43,'task.overdue','task','k2','task','60',NOW(),NOW(),'warning','s2','{}'::jsonb) RETURNING id`,
    )
    assert.ok(Number(ev.rows[0].id) > 120)
    const sub = await pool.query<{ id: string }>(
      `INSERT INTO event_subscriptions(owner_type,name,created_at,updated_at) VALUES ('owner','s2',NOW(),NOW()) RETURNING id`,
    )
    assert.ok(Number(sub.rows[0].id) > 140)
  }))
})
