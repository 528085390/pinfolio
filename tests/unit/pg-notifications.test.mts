import { localPgOnly } from './pg-availability.mts'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createPgHonoApp } from '../../server/bootstrap/pg-app.js'
import { createPgAppContainer } from '../../server/bootstrap/pg-container.js'
import { withTempPgCluster, withTestPgSchema } from '../helpers/pg-test-harness.mts'

test('PG17 Push 经统一调度器投递白名单 Webhook，停机归还租约，重启复用幂等键', localPgOnly, async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pinfolio-webhook-'))
  const previous = process.env.PINFOLIO_PROBE_ALLOWLIST
  const received = new EventEmitter()
  const requests: unknown[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push({ method: req.method, key: req.headers['idempotency-key'], body: JSON.parse(body) })
    // 首次只接收请求，响应前关闭应用，第二次返回成功。
    if (requests.length === 1) received.emit('waiting')
    else res.writeHead(204).end()
  })
  t.after(() => {
    server.close()
    server.closeAllConnections()
    if (previous === undefined) delete process.env.PINFOLIO_PROBE_ALLOWLIST
    else process.env.PINFOLIO_PROBE_ALLOWLIST = previous
    rmSync(dataDir, { recursive: true, force: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const url = 'http://127.0.0.1:' + addr.port + '/private?token=test-only'

  await withTempPgCluster(config => withTestPgSchema(config, async pool => {
    const version = (await pool.query('SHOW server_version')).rows[0].server_version
    t.diagnostic('PostgreSQL ' + version)
    assert.match(String(version), /^17[.]/)
    const options = { pool, dataDir, secretKey: Buffer.alloc(32, 7), testMode: true, ownsPool: false }
    const container = await createPgAppContainer(options)
    const name = 'notification-delivery'
    const app = createPgHonoApp(container)
    const post = (path: string, data: object, cookie = '') => app.request('/api/' + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(data),
    })
    const state = async () => (await pool.query(
      'SELECT status, attempts, due::float8 AS due, last_error FROM notification_deliveries')).rows
    try {
      const setup = await post('auth/setup', { password: 'isolated-notification-test' })
      const cookie = setup.headers.get('set-cookie')!.split(';')[0]
      const channel = { kind: 'webhook', events: ['down'], enabled: true, target: { url },
        gap: 86400, retries: 0, timeout: 30 }
      delete process.env.PINFOLIO_PROBE_ALLOWLIST
      assert.equal((await post('notifications', channel, cookie)).status, 400)
      process.env.PINFOLIO_PROBE_ALLOWLIST = '127.0.0.1'
      assert.equal((await post('notifications', channel, cookie)).status, 200)
      const monitor = await post('monitors', { type: 'push', name: 'batch' }, cookie)
      assert.equal(monitor.status, 201)
      const { pushToken } = await monitor.json() as { pushToken: string }
      assert.equal((await post('push/' + pushToken, { status: 'down', msg: 'sensitive' })).status, 200)
      const waiting = once(received, 'waiting', { signal: AbortSignal.timeout(10000) })
      const running = container.scheduler.runNow(name)
      await waiting
      await container.close()
      assert.equal(await running, true)
      assert.deepEqual(await state(), [{ status: 'pending', attempts: 0, due: 0, last_error: null }])
      assert.equal(container.scheduler.getSnapshots().find(job => job.name === name)?.consecutiveFailures, 0)
    } finally {
      await container.close()
    }
    const restarted = await createPgAppContainer(options)
    try {
      assert.equal(await restarted.scheduler.runNow(name), true)
      assert.deepEqual(await state(), [{ status: 'sent', attempts: 1, due: 0, last_error: null }])
      const expected = { method: 'POST', key: '1:1:down', body: { event: 'down', monitorId: 1, key: '1:1:down' } }
      assert.deepEqual(requests, [expected, expected])
    } finally {
      await restarted.close()
    }
  }))
})
