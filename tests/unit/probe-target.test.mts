import test from 'node:test'
import { withLocale } from '../../server/i18n.js'
import assert from 'node:assert/strict'
import dns from 'node:dns/promises'
import { once } from 'node:events'
import { createServer } from 'node:http'
import net from 'node:net'
import tls from 'node:tls'
import { DatabaseSync } from 'node:sqlite'
import { HostMetricsCollectorAdapter } from '../../server/contexts/hosts/infrastructure/host-metrics-collector.js'
import { MonitorEngine } from '../../server/contexts/monitoring/application/monitor-engine.js'
import { initMonitorTables, MonitorStore } from '../../server/contexts/monitoring/infrastructure/sqlite-monitor-repository.js'
import { parseStandalone } from '../../server/contexts/monitoring/domain/standalone.js'
import { DefaultMonitorProbeAdapter } from '../../server/contexts/monitoring/infrastructure/probes/index.js'
import { ProbeBlocked, resolveProbeHost } from '../../server/contexts/monitoring/infrastructure/probe-target.js'
import { runRecipe } from '../../server/contexts/monitoring/infrastructure/config-files.js'
import { formatTarget, renderMonitorSnapshot } from '../../server/contexts/monitoring/infrastructure/snapshot.js'
import { heartbeatCsv } from '../../server/contexts/backup/domain/core.js'
import { createLogger } from '../../server/shared/infrastructure/logger.js'

const direct = { mode: 'direct' as const, proxy: null, reason: 'test' }
const probe = new DefaultMonitorProbeAdapter()
const resolve = (host: string) => resolveProbeHost(host, AbortSignal.timeout(1500))
const http = (url: string) => parseStandalone({ type: 'http', url, timeout: 2 }, true).row
const tcp = (host: string) => parseStandalone({ type: 'port', host, port: 443, timeout: 2 }, true).row
test.beforeEach(() => { delete process.env.PINFOLIO_PROBE_ALLOWLIST })

async function listen(server: net.Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return (server.address() as net.AddressInfo).port
}

test('拒绝非公网地址、平台端点与特殊写法，精确例外不放行整段', async () => {
  for (const host of [
    '127.0.0.1', '127.1', '2130706433', '0177.0.0.1', '0x7f000001', '0x7f.1', '0', '10.0.0.1',
    '172.31.1.1', '192.168.7.8', '100.64.0.1', '169.254.169.254', '100.100.100.200', '168.63.129.16',
    '224.0.0.1', '255.255.255.255', '::', '::1', '[::ffff:7f00:1]', '::ffff:169.254.169.254',
    'fd00:ec2::254', 'fe80::1%eth0', 'fc00::1', 'ff02::1', '64:ff9b::a00:1', '2002:7f00:1::',
    'LocalHost.', 'a.localhost', 'box.LOCAL.', 'metadata.google.internal', 'gateway.home.arpa',
  ]) await assert.rejects(resolve(host), ProbeBlocked, host)
  for (const ip of ['8.8.8.8', '2606:4700:4700::1111']) assert.equal(await resolve(ip), ip)
  process.env.PINFOLIO_PROBE_ALLOWLIST = '*,10.0.0.0/8,10.0.0.2,::1,169.254.169.254'
  assert.equal(await resolve('10.0.0.2'), '10.0.0.2')
  assert.equal(await resolve('[::1]'), '::1')
  await assert.rejects(resolve('10.0.0.3'), ProbeBlocked)
  await assert.rejects(resolve('169.254.169.254'), ProbeBlocked)
})

test('SQLite 存量探针、HTTP 配方、SSH 和代理均在连接前阻断', async t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  initMonitorTables(db)
  const store = new MonitorStore(db)
  const engine = new MonitorEngine({ store, probe })
  const url = 'http://0x7f000001:8080/private?token=sentinel'
  const id = store.insertMonitor({ name: 'legacy', type: 'http', url })
  const result = await engine.probeNow(id)
  assert.equal(result.status, 0)
  assert.equal(store.getLatestHeartbeat(id)?.outbound_result, 'blocked')
  assert.doesNotMatch(result.msg, /sentinel|private/)
  const recipe = await runRecipe(id, { source: 'config', disabledReason: null, steps: [{ type: 'http', url, label: 'test' }] })
  assert.equal(recipe.ok, false)
  assert.match(recipe.steps[0].detail, /address policy/)
  const row = tcp('169.254.169.254')
  assert.equal((await probe.probe(row, direct)).outbound?.result, 'blocked')
  const ssh = { ...row, type: 'ssh' as const, ssh_password: 'sentinel', ssh_command: 'uptime' }
  assert.equal((await probe.probe(ssh, direct)).outbound?.result, 'blocked')
  for (const protocol of ['http', 'https', 'socks5', 'socks5h']) {
    const proxy = protocol + '://user:sentinel@127.0.0.1:8888'
    const res = await probe.probe(http('https://1.1.1.1'), { mode: 'proxy', proxy, reason: 'test' })
    assert.equal(res.outbound?.result, 'blocked')
    assert.doesNotMatch(res.msg, /sentinel/)
  }
})

test('DNS 全量校验，授权绑定名称和 IP，直连保留 Host 且每次只解析一次', async t => {
  let answers = ['10.0.0.1']
  const lookup = t.mock.method(dns, 'lookup', async () => answers.map(address => ({ address, family: net.isIP(address) })))
  const name = 'unit.example'
  await assert.rejects(resolve(name), ProbeBlocked)
  answers = ['1.1.1.1', '::1']
  await assert.rejects(resolve(name), ProbeBlocked)
  answers = ['127.0.0.1']
  process.env.PINFOLIO_PROBE_ALLOWLIST = '127.0.0.1'
  await assert.rejects(resolve(name), ProbeBlocked)
  process.env.PINFOLIO_PROBE_ALLOWLIST = name + '=127.0.0.1'
  let host = ''
  const server = createServer((req, res) => { host = req.headers.host!; res.end() })
  const port = await listen(server)
  t.after(() => { server.close() })
  lookup.mock.resetCalls()
  const row = http('http://' + name + ':' + port)
  assert.equal((await probe.probe(row, direct)).status, 1)
  assert.equal(host, name + ':' + port)
  assert.equal(lookup.mock.callCount(), 1)
  answers = ['1.1.1.1']
  await assert.rejects(resolve(name), ProbeBlocked)
  answers = ['127.0.0.2']
  assert.equal((await probe.probe(row, direct)).outbound?.result, 'blocked')
})

test('主机 HTTP 指标源默认拒绝内网，精确授权后只采集第一跳的成功响应', async t => {
  const hits: string[] = []
  const server = createServer((req, res) => {
    hits.push(req.url!)
    if (req.url === '/redirect/node.json') {
      res.writeHead(302, { location: '/private/sentinel' }).end()
    } else {
      res.end(JSON.stringify({ host: 'node', ts: 123 }))
    }
  })
  const port = await listen(server)
  t.after(() => { server.close() })
  const base = 'http://metrics.internal:' + port
  t.mock.method(dns, 'lookup', async () => [{ address: '127.0.0.1', family: 4 }])
  const config = { base: base + '/', hosts: [{ id: 'node', label: 'node', note: '' }] }
  const saved: string[] = []
  const collector = new HostMetricsCollectorAdapter({
    getConfig: () => config, saveHosts: hosts => hosts,
  }, {
    saveSample: (id, ts) => { saved.push(id + '-' + ts) },
    latestSamples: () => new Map(), seriesSince: () => [], sampleCount: () => saved.length, deleteSamples: () => 0,
  })
  const blocked = await collector.pollAll(true)
  assert.match(blocked.failed[0].error, /address policy/)
  assert.deepEqual(hits, [])
  process.env.PINFOLIO_PROBE_ALLOWLIST = '  metrics.internal = 127.0.0.1  '
  assert.equal((await collector.pollAll(true)).ok, 1)
  config.base = base + '/redirect/'
  const redirect = await collector.pollAll(true)
  assert.equal(redirect.failed[0].error, 'HTTP 302')
  assert.deepEqual(hits, ['/node.json', '/redirect/node.json'])
  assert.deepEqual(saved, ['node-123'])
})

test('端口策略拒绝后到达的取消信号不能覆盖 blocked', async () => {
  const controller = new AbortController()
  const pending = probe.probe(tcp('127.0.0.1'), direct, controller.signal)
  controller.abort()
  assert.equal((await pending).outbound?.result, 'blocked')
})

test('配方提前耗尽预算时也遮罩标签和上一步的诊断信息', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const label = 'test https://example.org/sentinel'
  const result = await runRecipe(1, {
    source: 'config', disabledReason: null,
    steps: [{ type: 'kuma-check', label }, { type: 'http', label }],
  }, {
    async probeNow() {
      t.mock.timers.tick(60_000)
      return { status: 1, ping: 10, msg: label }
    },
  })
  assert.equal(result.steps.length, 2)
  assert.equal(result.steps[1].ok, false)
  assert.equal(result.steps[1].ms, 0)
  assert.doesNotMatch(JSON.stringify(result), /sentinel/)
})

test('公网 HTTP 通过本地代理时 CONNECT 固定 IP，保留原始 Host，禁止跳转', async t => {
  const lookup = t.mock.method(dns, 'lookup', async () => [{ address: '1.1.1.1', family: 4 }])
  const requests: string[] = []
  const server = createServer()
  server.on('connect', (req, socket) => {
    requests.push(req.url!)
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    socket.once('data', chunk => {
      requests.push(String(chunk))
      socket.end('HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1/\r\nContent-Length: 0\r\n\r\n')
    })
  })
  const port = await listen(server)
  t.after(() => { server.close() })
  process.env.PINFOLIO_PROBE_ALLOWLIST = '127.0.0.1'
  const result = await probe.probe(http('http://unit.example/check'), {
    mode: 'proxy', proxy: 'http://127.0.0.1:' + port, reason: 'test',
  })
  assert.equal(result.msg, '302')
  assert.equal(requests.length, 2)
  assert.equal(requests[0], '1.1.1.1:80')
  assert.match(requests[1], /host: unit\.example/i)
  assert.equal(lookup.mock.callCount(), 1)
})

test('公网 TCP 通过 SOCKS5h 只发数字地址', async t => {
  t.mock.method(dns, 'lookup', async () => [{ address: '8.8.8.8', family: 4 }])
  let destination: number[] = []
  const server = net.createServer(socket => {
    socket.once('data', () => {
      socket.write(Buffer.from([5, 0]))
      socket.once('data', chunk => {
        destination = [...chunk]
        socket.end(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 80]))
      })
    })
  })
  const port = await listen(server)
  t.after(() => { server.close() })
  process.env.PINFOLIO_PROBE_ALLOWLIST = '127.0.0.1'
  const result = await probe.probe(tcp('unit.example'), {
    mode: 'proxy', proxy: 'socks5h://127.0.0.1:' + port, reason: 'test',
  })
  assert.equal(result.status, 1, result.msg)
  assert.deepEqual(destination, [5, 1, 0, 1, 8, 8, 8, 8, 1, 187])
})

test('日志、旧心跳审计和快照遮罩 URL、授权头、会话及令牌', () => {
  const url = 'https://user:sentinel@unit.example/api/push/sentinel?token=sentinel#sentinel'
  const msg = url + ' Authorization: Basic sentinel pb_session=sentinel {"secret":"sentinel"} pb_' + 'sentinel'.repeat(5) + 'abc'
  const lines: string[] = []
  createLogger({ write: line => lines.push(line) }).warn('probe', { error: new Error(msg), target: url, signature: 'sentinel',
    pb_session: 'sentinel', proxy: 'user:sentinel@unit.example',
    keyData: '-----BEGIN OPENSSH PRIVATE KEY-----\nsentinel\n-----END OPENSSH PRIVATE KEY-----' })
  lines.push(heartbeatCsv([{ time: '', monitor_id: 1, status: 0, monitor_name: url, msg, ping: null }]))
  lines.push(formatTarget({ type: 'http', url }), formatTarget({ type: 'ssh', ssh_command: 'curl ' + url }))
  const rows = [1, 2].map(id => ({
    ...tcp('1.1.1.1'), id, name: url, description: msg, group_name: url + id,
  }))
  const snapshot = renderMonitorSnapshot(rows, new Map())
  assert.equal(snapshot.match(/^## [*]{3}/gm)?.length, 2)
  const english = withLocale('en', () => renderMonitorSnapshot(rows, new Map()))
  const target = withLocale('en', () => formatTarget({ type: 'http', url, keyword: 'token=sentinel' }))
  assert.match(target, /Keyword: .*[*]{3}/)
  assert.equal(english.match(/1\.1\.1\.1:443/g)?.length, 2)
  lines.push(snapshot, english, target)
  for (const line of lines) assert.doesNotMatch(line, /sentinel/)
})

test('HTTPS 连接固定到验证地址，TLS 握手保留原域名且不忽略握手失败', async t => {
  const lookup = t.mock.method(dns, 'lookup', async () => [{ address: '127.0.0.1', family: 4 }])
  process.env.PINFOLIO_PROBE_ALLOWLIST = 'unit.example=127.0.0.1'
  let sni = ''
  const server = tls.createServer({
    SNICallback(name, cb) {
      sni = name
      cb(new Error('test handshake ends here'))
    },
  })
  const port = await listen(server)
  t.after(() => { server.close() })
  const result = await probe.probe(http('https://unit.example:' + port), direct)
  assert.equal(result.status, 0)
  assert.equal(sni, 'unit.example')
  assert.equal(lookup.mock.callCount(), 1)
})
