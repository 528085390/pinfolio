import { localPgOnly } from './pg-availability.mts'
import { Hono } from 'hono'
import { createLogger } from '../../server/shared/infrastructure/logger.js'
import { createHttpLoggerMiddleware } from '../../server/shared/interfaces/http-logger.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPgAppContainer } from '../../server/bootstrap/pg-container.js'
import { createPgHonoApp } from '../../server/bootstrap/pg-app.js'
import { collectPgBackup } from '../../server/contexts/backup/infrastructure/pg-backup-collect.js'
import { restorePgBackup } from '../../server/contexts/backup/infrastructure/pg-backup-restore.js'
import { hashPushToken } from '../../server/contexts/monitoring/domain/push.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import { withTempPgCluster, withTestPgSchema } from '../helpers/pg-test-harness.mts'
import { migratePg, PgUnitOfWork } from '../../server/db/pg/index.js'
import { exportPgSnapshot } from '../../server/contexts/backup/infrastructure/pg-backup-collect.js'
import { PgMailRepo } from '../../server/contexts/mail/infrastructure/pg-mail-repo.js'

test('PG 邮件清除 NUL，四张大表按完整主键跨页导出', localPgOnly, async () => {
  await withTempPgCluster(config => withTestPgSchema(config, async pool => {
    await migratePg(pool)
    const db = new PgUnitOfWork(pool)
    const repo = new PgMailRepo(db, db)
    await db.query(`INSERT INTO mail_accounts(host,username,created_at,updated_at)
      VALUES ('localhost','test',now(),now())`)
    const dirty = 'a\0中\0b'
    const from = { name: dirty, address: dirty }
    const common = { accountId: 1, folder: 'INBOX', uid: 1, subject: dirty, from, to: [from], date: null }
    await repo.insertRows(1, 'INBOX', [{ ...common, snippet: dirty, unread: true, flagged: false, size: 0 }])
    await repo.putBody({ ...common, cc: [], messageId: dirty, text: dirty, html: dirty, attachments: [] })
    const row = (await repo.pageRows([1], 'INBOX', 0, 1)).items[0]
    const body = await repo.getBody(1, 'INBOX', 1)
    for (const value of [row.subject, row.from?.address, row.to[0].name, row.snippet,
      body?.text, body?.html, body?.messageId, body?.from?.name]) assert.equal(value, 'a中b')

    await db.query(`INSERT INTO monitors(name,type,created_at,updated_at) VALUES ('test','push',now(),now())`)
    await db.query(`INSERT INTO heartbeats(monitor_id,status,time)
      SELECT 1,1,now() FROM generate_series(1,2001)`)
    await db.query(`INSERT INTO host_metrics(host,ts,data,received_at)
      SELECT 'h'||(i/777),9007199254740992+i,'{}',now() FROM generate_series(1,2001) i`)
    for (const [table, at] of [['mail_messages','synced_at'], ['mail_bodies','fetched_at']]) {
      await db.query(`INSERT INTO ${table}(account_id,folder,uid,${at})
        SELECT 1,'f'||(i/777),i,now() FROM generate_series(1,2001) i`)
    }
    const { tables } = await exportPgSnapshot(pool, new Date(), 'test')
    for (const [table, keys] of Object.entries({
      heartbeats: 'id', host_metrics: 'host,ts', mail_messages: 'account_id,folder,uid', mail_bodies: 'account_id,folder,uid',
    })) {
      const expected = await db.query(`SELECT ${keys} FROM ${table} ORDER BY ${keys}`)
      assert.deepEqual(tables[table].map(r => Object.fromEntries(keys.split(',').map(k => [k, r[k]]))), expected.rows)
    }
  }))
})

test('PG17 F3：隔离试测、Push 实报与断报、重启去重、逻辑备份独立恢复', localPgOnly, async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pinfolio-f3-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  let hits = 0
  const target = createServer((_, res) => { hits++; res.writeHead(200, 'unsafe-phrase').end() })
  await new Promise<void>(resolve => target.listen(0, '127.0.0.1', resolve))
  t.after(() => { target.close() })
  const address = target.address()
  assert.ok(address && typeof address !== 'string')
  const url = 'http://127.0.0.1:' + address.port
  await withTempPgCluster(config => withTestPgSchema(config, async pool => {
    t.diagnostic('PostgreSQL ' + (await pool.query('SHOW server_version')).rows[0].server_version)
    assert.deepEqual((await migratePg(pool)).applied, ['0001_initial', '0002_push_watch', '0003_incidents', '0004_notifications', '0005_agent_access', '0006_inbox', '0007_tasks', '0008_projects_collab', '0009_events', '0010_event_webhooks_sources', '0011_relations', '0012_inbox_enrichment', '0013_automation_rules', '0014_saved_views', '0015_queue_attempts', '0016_inbox_upload_intents', '0017_note_scope', '0018_db_perf_indexes'])
    assert.deepEqual((await migratePg(pool)).skipped, ['0001_initial', '0002_push_watch', '0003_incidents', '0004_notifications', '0005_agent_access', '0006_inbox', '0007_tasks', '0008_projects_collab', '0009_events', '0010_event_webhooks_sources', '0011_relations', '0012_inbox_enrichment', '0013_automation_rules', '0014_saved_views', '0015_queue_attempts', '0016_inbox_upload_intents', '0017_note_scope', '0018_db_perf_indexes'])
    const initial = await pool.query("SELECT checksum FROM schema_migrations WHERE version = '0001_initial'")
    assert.equal(initial.rows[0].checksum, 'ba90036967eb0dad218f0ec41a54138a9327405131768c4166df62d2e82c4ec7')
    const boot = () => createPgAppContainer({ pool, dataDir, testMode: true, ownsPool: false })
    let container = await boot()
    try {
      let app = createPgHonoApp(container)
      let cookie = ''
      const request = async (path: string, body?: unknown, method = body ? 'POST' : 'GET', auth = true) =>
        app.request('/api/' + path, { method, body: body ? JSON.stringify(body) : undefined,
          headers: { 'Content-Type': 'application/json', Cookie: auth ? cookie : '' } })
      const setup = await request('auth/setup', { password: 'test-only-local-f3' })
      assert.equal(setup.status, 200)
      cookie = setup.headers.get('set-cookie')!.split(';')[0]
      const send = async (path: string, body?: unknown, code = 200, method?: string, auth = true) => {
        const res = await request(path, body, method, auth)
        assert.equal(res.status, code)
        return await res.json() as any
      }
      const preview = (outboundMode = 'follow', code = 200) =>
        send('monitors/preview', { type: 'http', url, outboundMode }, code)
      await send('monitors', {}, 401, 'POST', false)
      await send('monitors/preview', { type: 'push' }, 400)
      await send('monitors/preview', { type: 'http', url, proxy: 'invalid' }, 400)
      await send('monitors/preview', { type: 'http', url: 'file:///invalid' }, 400)
      await send('monitors/preview', { type: 'port', host: '127.0.0.1', port: 65536 }, 400)
      await send('monitors', { type: 'push', name: 'Bad', graceS: 86401 }, 400)
      await send('monitors', { type: 'push', name: 'Bad', interval: 19 }, 400)
      await send('monitors', { type: 'http', name: 'Bad', url, outboundMode: 'unknown' }, 400)
      delete process.env.PINFOLIO_PROBE_ALLOWLIST
      assert.equal((await preview()).outbound.result, 'blocked')
      assert.equal(hits, 0)
      process.env.PINFOLIO_PROBE_ALLOWLIST = '127.0.0.1'
      t.after(() => { delete process.env.PINFOLIO_PROBE_ALLOWLIST })
      assert.equal((await preview()).msg, 'HTTP 200')
      assert.equal((await preview('proxy')).outbound.result, 'blocked')
      await pool.query("INSERT INTO settings(key,value) VALUES ('monitorOutboundMode','proxy'),('monitorOutboundProxy','invalid-json')")
      assert.equal((await preview()).outbound.result, 'blocked')
      await pool.query("DELETE FROM settings WHERE key IN ('monitorOutboundMode','monitorOutboundProxy')")
      for (let i = 0; i < 6; i++) await preview('proxy')
      const limited = await request('monitors/preview', { type: 'http', url, outboundMode: 'direct' })
      assert.equal(limited.status, 429)
      const retryAfter = Number(limited.headers.get('Retry-After'))
      assert.ok(Number.isInteger(retryAfter) && retryAfter > 0 && retryAfter <= 60)
      assert.equal(hits, 1)
      const count = async (table: string) => Number((await pool.query('SELECT count(*) n FROM ' + table)).rows[0].n)
      assert.equal(await count('monitors'), 0)
      assert.equal(await count('heartbeats'), 0)
      // 强制监视行违反约束，证明同一事务内的监控行也被回滚。
      await pool.query('ALTER TABLE push_watch ADD CONSTRAINT reject_test CHECK (grace_s <> 42)')
      await send('monitors', { type: 'push', name: 'Rollback', graceS: 42 }, 500)
      await pool.query('ALTER TABLE push_watch DROP CONSTRAINT reject_test')
      assert.equal(await count('monitors'), 0)
      const http = await send('monitors', { type: 'http', name: 'Web', url }, 201)
      const tcp = (name: string) => request('monitors', { type: 'port', name, host: '127.0.0.1', port: address.port })
      const concurrent = await Promise.all([tcp('TCP'), tcp(' TCP '), tcp('TCP')])
      assert.deepEqual(concurrent.map(res => res.status).sort(), [201, 409, 409])
      assert.equal(await count('monitors'), 2)
      await send('monitors/' + http.monitor.id + '/watch', { enabled: true }, 400, 'PUT')
      const created = await send('monitors', { type: 'push', name: 'Job', interval: 30, graceS: 5 }, 201)
      const { pushToken, monitor: { id } } = created
      const path = 'monitors/' + id
      assert.ok(/^pb_push_/.test(pushToken))
      assert.ok(!JSON.stringify(created.monitor).includes(pushToken))
      const stored = (await pool.query('SELECT push_token FROM monitors WHERE id=$1', [id])).rows[0]
      assert.ok(stored.push_token === hashPushToken(pushToken))
      const watch = async () => (await send(path)).monitor.pushWatch
      assert.equal((await watch()).state, 'waiting_first')
      const expire = async () => {
        await pool.query(`UPDATE push_watch SET armed_at=now()-interval '3 hours',
          last_received_at=last_received_at-interval '2 hours'`)
      }
      const scan = async () => {
        assert.equal(container.scheduler.getSnapshots().find(j => j.name === 'push-watch-scan')?.intervalMs, 30_000)
        assert.ok(await container.scheduler.runNow('push-watch-scan'))
      }
      await expire()
      await scan()
      const first = await watch()
      assert.equal(first.state, 'missing')
      assert.equal((await send('monitors')).summary.down, 1)
      assert.ok(first.notifiedAt && first.missingSince)
      await scan()
      await container.close()
      container = await boot()
      app = createPgHonoApp(container)
      await scan()
      assert.deepEqual(await watch(), first)
      assert.equal(await count('heartbeats'), 0)
      const backup = await collectPgBackup({ pool, dataDir, outputDir: dataDir, date: new Date(), instanceId: 'test' })
      await withTestPgSchema(config, async dest => {
        const restored = await restorePgBackup({ file: backup.file, pool: dest })
        assert.ok(restored.ok)
        assert.equal(restored.tableCounts.push_watch, 1)
        const sql = 'SELECT to_jsonb(w) AS state FROM push_watch w'
        assert.deepEqual((await dest.query(sql)).rows, (await pool.query(sql)).rows)
        assert.equal(dest.stats().waitingCount, 0)
        assert.equal(dest.stats().idleCount, dest.stats().totalCount)
      })
      const push = (token: string, status: string, code = 200) =>
        send('push/' + token, { status, msg: token }, code, 'POST', false)
      await push(pushToken, 'down')
      assert.equal((await watch()).state, 'ok')
      assert.equal((await send(path)).latest.status, 0)
      await expire()
      await scan()
      assert.equal((await watch()).state, 'missing')
      assert.equal((await send('monitors')).summary.down, 1) // 已有 DOWN 再断报只计一次
      const next = (await send(path + '/rotate-token', {})).token
      await push(pushToken, 'up', 404)
      await push(next, 'up')
      const received = await watch()
      assert.equal(received.state, 'ok')
      assert.equal(received.notifiedAt, null)
      assert.equal(Date.parse(received.nextDeadlineAt) - Date.parse(received.lastReceivedAt), 35000)
      assert.equal(await count('heartbeats'), 2)
      const history = JSON.stringify([await send(path), await send('monitors')])
      assert.ok(!history.includes(pushToken) && !history.includes(next))
      await expire()
      await scan()
      const overdue = await send('monitors')
      assert.equal(overdue.summary.down, 1)
      assert.equal(overdue.summary.up, 0)
      assert.equal((await send(path)).latest.status, 1)
      assert.equal(await count('heartbeats'), 2)
      await send(path + '/pause', {})
      assert.equal((await send('monitors')).summary.down, 0)
      await expire()
      await scan()
      assert.equal((await watch()).state, 'paused')
      assert.equal((await watch()).missingSince, null)
      await send(path + '/resume', {})
      await scan()
      const resumed = await watch()
      assert.equal(resumed.state, 'waiting_first')
      assert.equal(Date.parse(resumed.nextDeadlineAt) - Date.parse(resumed.armedAt), 35000)
      await send(path + '/watch', { enabled: false }, 200, 'PUT')
      assert.equal((await watch()).enabled, false)
      await send(path + '/watch', { enabled: true, graceS: 0 }, 200, 'PUT')
      assert.equal((await watch()).graceS, 0)
      await expire()
      const repo = container.monitoring.store
      const counts = await Promise.all([repo.scanMissing(), repo.scanMissing()])
      assert.equal(counts[0] + counts[1], 1)
      delete process.env.PINFOLIO_PROBE_ALLOWLIST
      const blocked = await container.monitoring.engine.probeNow(http.monitor.id)
      assert.equal(blocked.outbound?.result, 'blocked')
      assert.equal((await repo.getLatestHeartbeat(http.monitor.id))?.outbound_result, 'blocked')
      assert.equal(hits, 1)
      process.env.PINFOLIO_PROBE_ALLOWLIST = '127.0.0.1'
      const allowed = await container.monitoring.engine.probeNow(http.monitor.id)
      assert.equal(allowed.status, 1)
      assert.equal(allowed.msg, '200')
      assert.equal(hits, 2)
    } finally {
      await container.close()
    }
    const stats = pool.stats()
    assert.equal(stats.totalCount, stats.idleCount)
    assert.equal(stats.waitingCount, 0)
  }))
})

test('Push 请求路径和请求 ID 都不能把令牌带入日志', async () => {
  const lines: string[] = []
  const app = new Hono()
  app.use('*', createHttpLoggerMiddleware({ logger: createLogger({ write: line => lines.push(line) }) }))
  const sample = 'legacy-secret-marker'
  await app.request('/api/push/' + sample, { headers: { 'X-Request-Id': sample } })
  assert.ok(lines.length > 0 && lines.every(line => !line.includes(sample)))
})
