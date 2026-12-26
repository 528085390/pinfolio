import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:http'
import net from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { MonitorEngine } from '../../server/contexts/monitoring/application/monitor-engine.js'
import { parseStandalone } from '../../server/contexts/monitoring/domain/standalone.js'
import { initMonitorTables, MonitorStore } from '../../server/contexts/monitoring/infrastructure/sqlite-monitor-repository.js'
import { DefaultMonitorProbeAdapter } from '../../server/contexts/monitoring/infrastructure/probes/index.js'
import { probePort } from '../../server/contexts/monitoring/infrastructure/probes/port.js'

async function listen(server: net.Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return address.port
}

// 仅为本文件的回环测试服务器显式放行。
process.env.PINFOLIO_PROBE_ALLOWLIST = '127.0.0.1'

test('preview stops at relative Push and absolute loopback redirects, scheduled HTTP also stops', async t => {
  const hits: string[] = []
  const server = createServer((req, res) => {
    hits.push(req.url!)
    if (req.url === '/relative') res.writeHead(302, { location: '/api/push/sentinel' })
    if (req.url === '/absolute') res.writeHead(302, { location: base + '/land' })
    res.end()
  })
  const base = 'http://127.0.0.1:' + await listen(server)
  const db = new DatabaseSync(':memory:')
  t.after(() => { server.close(); db.close() })
  const probe = new DefaultMonitorProbeAdapter()
  const engine = new MonitorEngine({ store: new MonitorStore(db), probe })
  const row = (path: string) => parseStandalone({ type: 'http', url: base + path }, true).row
  for (const path of ['/relative', '/absolute']) {
    const result = await engine.preview(row(path))
    assert.equal(result.status, 0)
    assert.equal(result.msg, '302')
  }
  assert.deepEqual(hits, ['/relative', '/absolute'])
  const regular = await probe.probe(row('/absolute'), { mode: 'direct', proxy: null, reason: 'test' })
  assert.equal(regular.status, 0)
  assert.equal(regular.msg, '302')
  assert.deepEqual(hits, ['/relative', '/absolute', '/absolute'])
})

test('preview deadline closes a stalled HTTP request and releases the slot', { timeout: 15000 }, async t => {
  let reads = 0
  const server = createServer((_req, res) => {
    if (reads > 1) res.end()
  })
  const url = 'http://127.0.0.1:' + await listen(server)
  const db = new DatabaseSync(':memory:')
  t.after(() => { server.closeAllConnections(); server.close(); db.close() })
  const engine = new MonitorEngine({
    store: new MonitorStore(db), probe: new DefaultMonitorProbeAdapter(), maxConcurrency: 1,
    getGlobalOutbound: () => { reads++; return { mode: 'direct', proxy: null } },
  })
  const row = parseStandalone({ type: 'http', url }, true).row
  const arrived = once(server, 'request')
  const result = Promise.allSettled([engine.preview(row)])
  const [, response] = await arrived
  const closed = once(response, 'close')
  const [running] = await result
  assert.ok(running.status === 'rejected' || running.value.status === 0)
  await closed
  assert.equal(reads, 1)
  assert.equal((await engine.preview(row)).status, 1)
})

test('an expired preview leaves the queue without looking up outbound or probing', async t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  initMonitorTables(db)
  const store = new MonitorStore(db)
  const row = parseStandalone({ type: 'http', name: 'busy', url: 'https://example.org' }).row
  const id = store.insertMonitor(row)
  let reads = 0
  const gate = new EventEmitter()
  const started = once(gate, 'started')
  const engine = new MonitorEngine({
    store, maxConcurrency: 1,
    getGlobalOutbound: () => { reads++; return { mode: 'direct', proxy: null } },
    probe: { async probe() { gate.emit('started'); await once(gate, 'release'); return { status: 1, ping: 1, msg: 'OK' } } },
  })
  const regular = engine.probeNow(id)
  await started
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const expired = assert.rejects(engine.preview(row), /timeout/)
  t.mock.timers.tick(8000)
  await expired
  gate.emit('release')
  await regular
  assert.equal(reads, 1)
})

test('port preview cancellation closes a stalled SOCKS handshake', { timeout: 3000 }, async t => {
  const server = net.createServer()
  const port = await listen(server)
  const controller = new AbortController()
  const row = parseStandalone({ type: 'port', host: '1.1.1.1', port: 443 }, true).row
  const connected = once(server, 'connection')
  const result = probePort(row, {
    mode: 'proxy', proxy: 'socks5h://127.0.0.1:' + port, reason: 'test',
  }, controller.signal)
  const [socket] = await connected
  t.after(() => { socket.destroy(); server.close() })
  await once(socket, 'data')
  const closed = once(socket, 'close')
  controller.abort()
  assert.equal((await result).status, 0)
  await closed
})
