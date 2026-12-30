import { localPgOnly } from './pg-availability.mts'
import { Notifications } from '../../server/contexts/monitoring/application/notifications.js'
import { SqlNotifications } from '../../server/contexts/monitoring/infrastructure/notification-store.js'
import { pgParams } from '../../server/contexts/monitoring/infrastructure/incident-statements.js'
import { isEncrypted } from '../../server/secrets/crypto.js'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { migrate } from '../../server/migrations.js'
import { migrateSqliteToPg } from '../../server/db/pg/migrate-from-sqlite.js'
import type { IncidentDetail, IncidentPage } from '../../shared/incidents.js'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withTempPgCluster, withTestPgSchema } from '../helpers/pg-test-harness.mts'
import { migratePg } from '../../server/db/pg/index.js'
import { createPgAppContainer } from '../../server/bootstrap/pg-container.js'
import { createPgHonoApp } from '../../server/bootstrap/pg-app.js'
import { collectPgBackup } from '../../server/contexts/backup/infrastructure/pg-backup-collect.js'
import { restorePgBackup } from '../../server/contexts/backup/infrastructure/pg-backup-restore.js'
import { readTar, createTar } from '../../server/contexts/backup/infrastructure/tar.js'

test('PG17 F4 事件并发、游标、复盘与独立恢复', localPgOnly, async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pinfolio-f4-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  await withTempPgCluster(config => withTestPgSchema(config, async pool => {
    const version = (await pool.query('SHOW server_version')).rows[0].server_version
    t.diagnostic('PostgreSQL ' + version)
    assert.match(String(version), /^17[.]/)
    assert.deepEqual((await migratePg(pool)).applied.slice(2), ['0003_incidents', '0004_notifications', '0005_agent_access', '0006_inbox', '0007_tasks', '0008_projects_collab', '0009_events', '0010_event_webhooks_sources', '0011_relations', '0012_inbox_enrichment', '0013_automation_rules', '0014_saved_views', '0015_queue_attempts', '0016_inbox_upload_intents', '0017_note_scope', '0018_db_perf_indexes'])
    assert.equal((await migratePg(pool)).applied.length, 0)
    const container = await createPgAppContainer({ pool, dataDir, secretKey: Buffer.alloc(32, 7), testMode: true, ownsPool: false })
    try {
      const app = createPgHonoApp(container)
      let cookie = ''
      function req(path: string, body?: unknown, method = body ? 'POST' : 'GET') {
        return app.request('/api/' + path, { method, body: body ? JSON.stringify(body) : undefined,
          headers: { 'Content-Type': 'application/json', Cookie: cookie, 'Accept-Language': 'en' } })
      }
      async function send(path: string, body?: unknown, code = 200, method?: string) {
        const response = await req(path, body, method)
        assert.equal(response.status, code, path.split('/')[0])
        return await response.json() as any
      }
      const setup = await req('auth/setup', { password: 'test-only-local-f4' })
      await send('notifications', undefined, 401)
      await send('notifications', {}, 401)
      await send('notifications/deliveries', undefined, 401)
      await send('incidents', undefined, 401)
      await send('incidents/1/note', { content: 'test' }, 401)
      cookie = setup.headers.get('set-cookie')!.split(';')[0]
      const cfg = { kind: 'webhook', events: ['down','missing','reported','recovered'],
        enabled: true, gap: 0, timeout: 5, retries: 1 }
      for (const url of ['ftp://8.8.8.8', 'http://127.1', 'http://169.254.169.254', 'http://[::1]', 'http://10.1.1.1']) {
        await send('notifications', { ...cfg, target: { url } }, 400)
      }
      const channel = await send('notifications', { ...cfg, target: { url: 'https://8.8.8.8/private-token' } })
      assert.deepEqual(channel, { ...cfg, id: 1 })
      assert.ok(isEncrypted(String((await pool.query('SELECT target FROM notification_channels')).rows[0].target)))
      await send('notifications/1', { enabled: 'false' }, 400, 'PATCH')
      await send('notifications/1', { junk: 'x'.repeat(33000) }, 413, 'PATCH')
      await send('notifications/deliveries?limit=101', undefined, 400)
      await send('notifications/deliveries?cursor=1&cursor=2', undefined, 400)
      await send('notifications/1', { enabled: false }, 200, 'PATCH')
      await send('notifications/1/test', {}, 404)
      await send('notifications/1', cfg, 200, 'PUT')
      assert.deepEqual(await send('notifications'), [channel])
      const { store, engine } = container.monitoring
      const { monitor: { id }, pushToken } = await send('monitors', { type: 'push', name: 'batch' }, 201)
      const list = (state = 'all'): Promise<IncidentPage> => send('incidents?state=' + state)
      const beat = async (status: number) => {
        const payload = { monitor_id: id, status, ping: null, msg: 'private signal', duration: 0, down_count: 1,
          time: new Date().toISOString() }
        const beatId = await store.recordHeartbeat(payload)
        await engine.notifyBeat(id, { ...payload, id: beatId })
      }
      await beat(2)
      assert.deepEqual((await list()).items, [])
      await Promise.all(Array.from({ length: 6 }, () => beat(0)))
      const first = await list('open')
      assert.equal(first.items.length, 1)
      assert.equal(first.items[0].occurrences, 6)
      const path = 'incidents/' + first.items[0].id
      await assert.rejects(pool.query(`INSERT INTO incidents(monitor_id,kind,opened_at,last_at)
        VALUES ($1,'down',now(),now())`, [id]), { code: '23505' })
      await beat(2)
      await pool.query("UPDATE heartbeats SET msg = $1 WHERE status=2", ['upstream refused: Ｆｕｌｌ\u200bＷｉｄｔｈ   signal at worker-7'])
      await beat(1)
      const detail: IncidentDetail = await send(path)
      assert.deepEqual(detail.timeline.map(e => e.event), ['opened', 'last', 'recovered'])
      assert.ok(!JSON.stringify(detail).includes('private signal'))
      // 新一页都是无关心跳，旧页中的原文和片段仍应被拒绝。
      await pool.query(`INSERT INTO heartbeats(monitor_id, status, time, msg)
        SELECT $1, 2, now(), 'page filler' FROM generate_series(1, 512)`, [id])
      for (const body of [{ msg: 'raw', content: 'example-f4-summary' }, { content: 'probe private signal' },
        { content: 'probe ｐｒｉ\u200bｖａｔｅ\nsignal' }, { content: 'fullwidth\tsignal' },
        { content: 'worker-7' }, { content: '摘录 full\u200bwidth signal' }, { content: 'example.org/health' },
        { content: 'token=abc' }, { content: 'https://example.org' }, { content: pushToken }]) {
        const bad = await send(path + '/note', body, 400)
        assert.equal(bad.code, 'unsafe_draft')
        assert.ok(!JSON.stringify(bad).includes(body.content))
      }
      await pool.query("DELETE FROM heartbeats WHERE monitor_id=$1 AND msg='page filler'", [id])
      const confirm = () => send(path + '/note', { content: '  ｒｅ\u200bstart worker  ' })
      await pool.query('ALTER TABLE incidents ADD CONSTRAINT refuse_note CHECK(note_id IS NULL)')
      await send(path + '/note', { content: 'rollback' }, 500)
      assert.equal((await pool.query('SELECT * FROM notes')).rows.length, 0)
      await pool.query('ALTER TABLE incidents DROP CONSTRAINT refuse_note')
      const notes = await Promise.all([confirm(), confirm(), confirm()])
      assert.equal(new Set(notes.map(n => n.noteId)).size, 1)
      assert.equal((await pool.query('SELECT * FROM notes')).rows.length, 1)
      assert.equal((await send(path)).note.content, 'restart worker')
      await beat(0)
      await beat(3)
      await beat(0)
      await pool.query("UPDATE push_watch SET armed_at = now() - interval '1 day'")
      await pool.withClient(async client => {
        await client.query('BEGIN')
        try {
          await client.query('SELECT id FROM monitors WHERE id = $1 FOR UPDATE', [id])
          assert.equal(await store.scanMissing(), 0)
        } finally {
          await client.query('ROLLBACK')
        }
      })
      const scans = await Promise.all([store.scanMissing(), store.scanMissing()])
      assert.deepEqual(scans.sort(), [0, 1])
      await container.scheduler.runNow('push-watch-scan')
      await container.scheduler.runNow('push-watch-scan')
      assert.deepEqual((await list('open')).items.map(i => i.kind), ['missing', 'down'])
      await send('push/' + pushToken, { status: 'down' })
      assert.equal((await list('open')).items[0].occurrences, 2)
      await send('monitors/' + id + '/pause', {})
      await send('monitors/' + id + '/resume', {})
      await beat(0)
      const page = await send('incidents?limit=2&monitorId=' + id)
      const next = await send('incidents?cursor=' + page.nextCursor)
      assert.deepEqual([...page.items, ...next.items], (await list()).items)
      assert.equal(next.nextCursor, null)
      for (const bad of ['?cursor=01', '?state=bogus', '?limit=101', '?monitorId=-1', '/1.5']) {
        await send('incidents' + bad, undefined, 400)
      }
      await send('incidents/9000', undefined, 404)
      const deliveries = await send('notifications/deliveries')
      assert.deepEqual(deliveries.items.map((i: any) => i.event).reverse(),
        ['down','recovered','down','down','missing','reported','down'])
      assert.equal((await send('notifications/deliveries?limit=1')).items.length, 1)
      assert.ok(!JSON.stringify(deliveries).includes('private'))
      let now = Date.now()
      const queue = new SqlNotifications(async (sql, args) => (await pool.query(pgParams(sql), args)).rows)
      const keys: string[] = []
      const job = new Notifications(queue, {
        async seal() { throw Error() },
        async send(task) { keys.push(task.message.key); throw Error('private') },
      }, () => now).job()
      const run = () => job.run(new AbortController().signal)
      await Promise.all([run(), run(), run()])
      assert.equal(keys.length, 1)
      now += 29999
      await run()
      assert.equal(keys.length, 1)
      now++
      await run()
      assert.equal(keys[0], keys[1])
      assert.equal(keys.length, 3)
      const failed = (await send('notifications/deliveries')).items.at(-1)
      assert.equal(failed.status, 'failed')
      assert.equal(failed.lastError, 'delivery_failed')
      const backup = await collectPgBackup({ pool, dataDir, outputDir: dataDir, date: new Date(), instanceId: 'test' })
      await withTestPgSchema(config, async dest => {
        const result = await restorePgBackup({ pool: dest, file: backup.file })
        assert.ok(result.ok)
        assert.ok(result.sequencesCalibrated.includes('incidents'))
        for (const table of ['incidents', 'incident_cursor', 'notification_channels', 'notification_deliveries']) {
          const sql = 'SELECT to_jsonb(t) AS row FROM ' + table + ' t ORDER BY 1'
          assert.deepEqual((await dest.query(sql)).rows, (await pool.query(sql)).rows)
          assert.ok(result.tableCounts[table])
          const entries = readTar(gunzipSync(readFileSync(backup.file)))
          const snapshot = entries.find(e => e.name === 'pg-snapshot.json')!
          const data = JSON.parse(snapshot.data.toString())
          delete data.tables[table]
          snapshot.data = Buffer.from(JSON.stringify(data))
          const manifest = entries.find(e => e.name === 'manifest.json')!
          const meta = JSON.parse(manifest.data.toString())
          const member = meta.members.find((m: { name: string }) => m.name === snapshot.name)
          member.sha256 = createHash('sha256').update(snapshot.data).digest('hex')
          member.size = snapshot.data.length
          manifest.data = Buffer.from(JSON.stringify(meta))
          const file = join(dataDir, 'broken.tar.gz')
          writeFileSync(file, gzipSync(createTar(entries)))
          const bad = await restorePgBackup({ pool: dest, file })
          assert.deepEqual(bad.errors, ['PG snapshot is missing ' + table])
          assert.deepEqual((await dest.query(sql)).rows, (await pool.query(sql)).rows)
        }
      })
      await send('monitors/' + id + '?confirm=batch', undefined, 200, 'DELETE')
      assert.deepEqual((await list('open')).items, [])
      assert.deepEqual((await list('closed')).items.map(i => i.endReason),
        ['deleted', 'reported', 'paused', 'maintenance', 'recovered'])
      assert.equal((await send(path)).noteId, notes[0].noteId)
    } finally {
      await container.close()
    }
  }))
})

test('SQLite v16 迁入 PG17 保留 Agent、复盘、监视行、消费游标与投递队列', localPgOnly, async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pinfolio-f4-sqlite-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const sqlitePath = join(dataDir, 'fixture.db')
  const db = new DatabaseSync(sqlitePath)
  try {
    migrate(db)
    db.exec(`PRAGMA foreign_keys=OFF;
      INSERT INTO notification_channels(kind,enabled,events,target,gap,retries,timeout)
        VALUES ('webhook',1,',missing,','sealed',30,3,10);
      INSERT INTO monitors(name,type,created_at,updated_at) VALUES('job','push',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
      INSERT INTO notes(content,created_at,updated_at) VALUES('summary',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
      UPDATE notes SET content='summary';
      INSERT INTO notes(id,content,created_at,updated_at) VALUES(21,'removed',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
      DELETE FROM notes WHERE id=21;
      INSERT INTO inbox_items(title,content,source_type,content_fingerprint,space_key,created_by_kind,tags,captured_at,updated_at)
        VALUES('test','test','text','hash','owner','owner','["tag"]',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
      INSERT INTO agent_tokens(name,token_hash,scopes,created_at,expires_at,revoked_at)
        VALUES('test','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','notes:read',1,3,2);
      INSERT INTO agent_audit(agent_id,action,resource_id,occurred_at,status,request_id)
        VALUES(1,'note_update',1,1,200,'fixture');
      INSERT INTO push_watch(monitor_id,armed_at) VALUES(1,CURRENT_TIMESTAMP);
      INSERT INTO incident_cursor(monitor_id,heartbeat_id) VALUES(1,48);
      INSERT INTO incidents(id,monitor_id,kind,opened_at,last_at,note_id)
        VALUES(60,1,'down',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,1),(72,1,'missing',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,NULL);
      INSERT INTO push_watch(monitor_id,armed_at) VALUES(999,CURRENT_TIMESTAMP);
      INSERT INTO incident_cursor(monitor_id,heartbeat_id) VALUES(999,99);
      INSERT INTO incidents(id,monitor_id,kind,opened_at,last_at,note_id)
        VALUES(73,999,'down',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,999);
      INSERT INTO incidents(id,monitor_id,kind,opened_at,last_at,note_id,ended_at,end_reason)
        VALUES(74,999,'down',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,888,CURRENT_TIMESTAMP,'deleted')`)
  } finally { db.close() }
  await withTempPgCluster(config => withTestPgSchema(config, async pool => {
    const options = { pool, dataDir, sqlitePath, batchSize: 1 }
    const dry = await migrateSqliteToPg({ ...options, dryRun: true })
    assert.equal(dry.orphans.push_watch, 1)
    assert.equal(dry.orphans.incident_cursor, 1)
    assert.equal(dry.orphans.incidents, 1)
    assert.equal(dry.orphans.incidents_note_id_nullified, 1)
    assert.equal(dry.orphans.totalSkipped, 3)
    assert.equal(dry.orphans.totalNullified, 1)
    await migratePg(pool)
    // 游标表失败时，清空操作和所有已插入的批次必须一起撤销。
    await pool.query("INSERT INTO notes(content,created_at,updated_at) VALUES('before',now(),now())")
    await pool.query('ALTER TABLE incident_cursor ADD CONSTRAINT reject_cursor CHECK (heartbeat_id <> 48)')
    await assert.rejects(migrateSqliteToPg({ ...options, truncateTarget: true }), { code: '23514' })
    assert.deepEqual((await pool.query('SELECT content FROM notes')).rows, [{ content: 'before' }])
    for (const table of ['monitors', 'incidents', 'push_watch', 'incident_cursor']) {
      assert.equal((await pool.query(`SELECT 1 FROM ${table}`)).rows.length, 0)
    }
    await pool.query('ALTER TABLE incident_cursor DROP CONSTRAINT reject_cursor')
    const report = await migrateSqliteToPg({ ...options, truncateTarget: true })
    assert.deepEqual(report.orphans, dry.orphans)
    assert.deepEqual(report.tableCounts, dry.tableCounts)
    assert.equal(report.tableCounts.inbox_items, 1)
    assert.deepEqual((await pool.query("SELECT tags FROM inbox_items")).rows, [{ tags: ['tag'] }])
    assert.equal(report.tableCounts.agent_tokens, 1)
    assert.equal(report.tableCounts.agent_audit, 1)
    assert.equal((await pool.query('SELECT version FROM notes')).rows[0].version, 2)
    assert.equal(Number((await pool.query("SELECT nextval(pg_get_serial_sequence('notes','id')) AS id")).rows[0].id), 22)
    assert.equal(Number((await pool.query('SELECT revoked_at FROM agent_tokens')).rows[0].revoked_at), 2)
    assert.equal(report.tableCounts.notification_channels, 1)
    assert.equal(report.tableCounts.notification_deliveries, 1)
    assert.deepEqual((await pool.query('SELECT dedup,status FROM notification_deliveries')).rows,
      [{ dedup: '72:missing', status: 'pending' }])
    assert.equal(report.tableCounts.incidents, 3)
    assert.equal(report.tableCounts.incident_cursor, 1)
    assert.deepEqual((await pool.query('SELECT end_reason,note_id FROM incidents WHERE monitor_id=999')).rows,
      [{ end_reason: 'deleted', note_id: null }])
    assert.equal(report.tableCounts.push_watch, 1)
    assert.equal(Number((await pool.query('SELECT heartbeat_id FROM incident_cursor')).rows[0].heartbeat_id), 48)
    assert.equal((await pool.query('SELECT content FROM notes n JOIN incidents i ON n.id=i.note_id')).rows[0].content, 'summary')
    const next = await pool.query(`INSERT INTO incidents(monitor_id,kind,opened_at,last_at)
      VALUES (2,'down',now(),now()) RETURNING id`)
    assert.equal(Number(next.rows[0].id), 75)
  }))
})
