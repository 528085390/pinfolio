import http from 'node:http'
import tls from 'node:tls'
import net from 'node:net'
import dns from 'node:dns/promises'
import { once } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { migrate, MIGRATIONS } from '../../server/migrations.js'
import { decryptText } from '../../server/secrets/crypto.js'
import { SqlNotifications } from '../../server/contexts/monitoring/infrastructure/notification-store.js'
import { NotificationTransport, publicAddress } from '../../server/contexts/monitoring/infrastructure/notification-transport.js'
import { Notifications } from '../../server/contexts/monitoring/application/notifications.js'

test.beforeEach(() => { delete process.env.PINFOLIO_PROBE_ALLOWLIST })

test('Webhook allowlist exceptions do not override the SMTP public IPv4 policy', async () => {
  const transport = new NotificationTransport(() => Buffer.alloc(32))
  for (const ip of ['0.1.2.3','::1','::ffff:127.0.0.1','168.63.129.16','100.64.0.1','172.31.255.255',
    '198.19.1.1','224.0.0.1','192.168.1.1','169.254.169.254']) assert.equal(publicAddress(ip), false)
  for (const url of ['http://8.8.8.8:0','http://0x7f000001','http://2130706433','file:///a','https://name:pw@8.8.8.8',
    'http://[::ffff:127.0.0.1]']) await assert.rejects(transport.seal('webhook', { url }))
  process.env.PINFOLIO_PROBE_ALLOWLIST = '*,10.0.0.0/8,10.0.0.2,169.254.169.254,100.100.100.200,::ffff:7f00:1'
  await transport.seal('webhook', { url: 'https://10.0.0.2/path' })
  for (const host of ['10.0.0.3','169.254.169.254','100.100.100.200','[::ffff:7f00:1]']) {
    await assert.rejects(transport.seal('webhook', { url: 'https://' + host }))
  }
  const mail = { host: '8.8.8.8', user: 'user', password: 'sensitive', from: 'a@example.org', to: 'b@example.org' }
  await assert.rejects(transport.seal('email', { ...mail, to: 'a@example.org\r\nBcc:b@example.org' }))
  await assert.rejects(transport.seal('email', { ...mail, host: '127.0.0.1' }))
  await assert.rejects(transport.seal('email', { ...mail, host: '10.0.0.2' }))
  const sealed = await transport.seal('email', mail)
  assert.ok(!sealed.includes('sensitive'))
  assert.deepEqual(JSON.parse(decryptText(sealed, Buffer.alloc(32))), mail)
})

test('SQLite v14 subscriptions, rollback, test queue, retry, minimum gap and lease recovery', async t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('PRAGMA foreign_keys=ON')
  assert.equal(migrate(db), MIGRATIONS.at(-1)!.version)
  const store = new SqlNotifications(async (sql, args) => db.prepare(sql).all(...args))
  let now = Date.now()
  const messages: unknown[] = []
  const service = new Notifications(store, {
    async seal() { return 'sealed' },
    async send(task) {
      messages.push(task.message)
      if (messages.length < 3) throw Error('private')
    },
  }, () => now)
  const cfg = { kind: 'webhook', events: ['down','reported'], enabled: true, gap: 5, timeout: 1, retries: 2 }
  for (const change of [{ timeout: 0 }, { retries: 6 }, { events: [] }, { events: ['down','down'] }, { extra: true }]) {
    await assert.rejects(service.save({ ...cfg, target: {}, ...change }))
  }
  await service.save({ ...cfg, target: {} })
  const open = "INSERT INTO incidents(monitor_id,kind,opened_at,last_at) VALUES (9,'down','a','a')"
  db.exec('BEGIN;' + open + ';ROLLBACK')
  assert.deepEqual(await store.history(100,10), [])
  db.exec(open)
  db.exec("UPDATE incidents SET occurrences=2; UPDATE incidents SET ended_at='b', end_reason='recovered'")
  await service.test(1)
  const run = () => service.job().run(new AbortController().signal)
  await Promise.all([run(),run()])
  assert.equal(messages.length, 1)
  now += 30000
  await run()
  now += 59999
  await run()
  assert.equal(messages.length, 2)
  now++
  await run()
  assert.deepEqual(messages, Array(3).fill({ event: 'down', monitorId: 9, key: '1:1:down' }))
  assert.equal((await store.history(100,10))[1].status, 'sent')
  now += 5000
  assert.ok(await store.claim(now))
  assert.equal(await store.claim(now + 59999), null)
  now += 60000
  await run()
  assert.equal((await store.history(100,10))[0].status, 'sent')
  await service.remove(1)
  assert.deepEqual(await store.history(100,10), [])
})

test('Webhook 复查 DNS，固定连接地址，只发送最小 JSON，拒绝跟随重定向', async t => {
  const transport = new NotificationTransport(() => Buffer.alloc(32))
  const store = new DatabaseSync(':memory:')
  migrate(store)
  const db = new SqlNotifications(async (sql, args) => store.prepare(sql).all(...args))
  const service = new Notifications(db, transport)
  const calls: string[] = []
  const server = http.createServer(async (req, res) => {
    let data = ''
    for await (const chunk of req) data += chunk
    calls.push(JSON.stringify([req.method, req.headers.host, req.headers['idempotency-key'], JSON.parse(data)]))
    if (req.url === '/redirected') { res.end(); return }
    if (calls.length === 3) return // 保持连接，等待投递超时。
    if (calls.length === 2) { res.writeHead(204).end(); return }
    res.writeHead(307, { Location: '/redirected' }).end()
  })
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    server.close()
    store.close()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const host = 'notify.example.org:' + (server.address() as net.AddressInfo).port
  const url = 'http://' + host + '/private?key=secret'
  let addresses = ['127.0.0.1']
  let lookups = 0
  t.mock.method(dns, 'lookup', async () => {
    lookups++
    return addresses.map(address => ({ address, family: net.isIP(address) }))
  })
  await assert.rejects(transport.seal('webhook', { url }))
  process.env.PINFOLIO_PROBE_ALLOWLIST = '127.0.0.1'
  await assert.rejects(transport.seal('webhook', { url }))
  process.env.PINFOLIO_PROBE_ALLOWLIST = 'notify.example.org = 127.0.0.1'
  lookups = 0
  await service.save({ kind: 'webhook', enabled: true, events: ['down'], gap: 0, retries: 0, timeout: 1,
    target: { url } })
  store.exec("INSERT INTO incidents(monitor_id,kind,opened_at,last_at) VALUES (9,'down','a','a')")
  await service.job().run(new AbortController().signal)
  assert.equal(lookups, 2)
  assert.deepEqual(calls, [JSON.stringify(['POST',host,'1:1:down',
    { event: 'down', monitorId: 9, key: '1:1:down' }])])
  assert.equal((await db.history(99, 1))[0].status, 'failed')
  addresses = ['127.0.0.1','::1']
  await service.test(1)
  await service.job().run(new AbortController().signal)
  assert.equal(calls.length, 1)
  assert.equal((await db.history(99, 1))[0].status, 'failed')
  addresses = ['127.0.0.1']
  await service.test(1)
  await service.job().run(new AbortController().signal)
  assert.equal((await db.history(99, 1))[0].status, 'sent')
  await service.test(1)
  await service.job().run(new AbortController().signal)
  assert.equal(calls.length, 3)
  assert.equal((await db.history(99, 1))[0].lastError, 'timeout')
})

test('邮件告警通过独立 SMTP 身份发送，正文只含事件摘要', async t => {
  const db = new DatabaseSync(':memory:')
  migrate(db)
  const store = new SqlNotifications(async (sql, args) => db.prepare(sql).all(...args))
  const service = new Notifications(store, new NotificationTransport(() => Buffer.alloc(32)))
  let data = '', authenticated = false, greeting = ''
  // 只在传输层替换 TLS 连接，SMTP 对话走锁文件中的真实实现。
  const server = net.createServer(socket => {
    socket.write('220 ready\r\n')
    let buffer = '', reading = false
    socket.on('data', chunk => {
      buffer += chunk.toString()
      while (buffer.includes('\r\n')) {
        const line = buffer.slice(0, buffer.indexOf('\r\n'))
        buffer = buffer.slice(line.length + 2)
        if (reading && line !== '.') { data += line + '\n'; continue }
        if (line === '.') reading = false
        if (line.startsWith('EHLO ')) {
          greeting = line
          socket.write('250-test\r\n250 AUTH PLAIN\r\n')
        } else if (line.startsWith('AUTH PLAIN ')) {
          authenticated = true
          socket.write('235 ok\r\n')
        } else if (line === 'DATA') {
          reading = true
          socket.write('354 go\r\n')
        } else socket.write('250 ok\r\n')
      }
    })
  })
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    server.close()
    db.close()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.mock.method(tls, 'connect', (opts: tls.ConnectionOptions) => {
    assert.equal(opts.host, '8.8.8.8')
    assert.equal(opts.port, 465)
    assert.equal(opts.rejectUnauthorized, true)
    const socket = net.connect((server.address() as net.AddressInfo).port, '127.0.0.1')
    socket.once('connect', () => socket.emit('secureConnect'))
    return socket
  })
  syncBuiltinESMExports()
  await service.save({ kind: 'email', enabled: true, gap: 0, timeout: 5, retries: 0, events: ['down'],
    target: { host: '8.8.8.8', user: 'private', password: 'sensitive', from: 'a@example.org', to: 'b@example.org' } })
  await service.test(1)
  await service.job().run(new AbortController().signal)
  assert.equal((await store.history(99, 1))[0].status, 'sent')
  assert.ok(authenticated)
  assert.equal(greeting, 'EHLO pinfolio.local')
  assert.match(data, /Subject: Pinfolio \/ test/)
  assert.match(data, /"event":"test"/)
  assert.doesNotMatch(data, /private|sensitive|8\.8\.8\.8/)
})

test('停机归还在途租约，不消耗最后一次重试，也不占用最小间隔', async t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  migrate(db)
  const store = new SqlNotifications(async (sql, args) => db.prepare(sql).all(...args))
  let now = Date.now()
  const controller = new AbortController()
  const service = new Notifications(store, {
    async seal() { return 'sealed' },
    async send({ delivery }, signal) {
      if (delivery.attempts === 1) throw Error('transport failure')
      controller.abort()
      signal.throwIfAborted()
    },
  }, () => now)
  await service.save({ kind: 'webhook', enabled: true, events: ['down'], gap: 30, retries: 1, timeout: 10, target: {} })
  await service.test(1)
  const job = service.job()
  await job.run(controller.signal)
  const [failed] = await store.history(100, 1)
  assert.equal(failed.lastError, 'delivery_failed')
  now += 30000
  await job.run(controller.signal)
  const [released] = await store.history(100, 1)
  assert.deepEqual(released, { ...failed, status: 'pending', attempts: 1, due: 0, lastError: null, started: null })
  const task = await store.claim(now)
  assert.equal(task?.delivery.attempts, 2)
  const newer = await store.claim(now + 60000)
  assert.ok(newer && task)
  await store.release(task.delivery)
  assert.deepEqual((await store.history(100, 1))[0], newer.delivery)
})

test('队列错误只保留有界脱敏摘要，不暴露密钥、网址和后续详情', async () => {
  const store = new SqlNotifications(async () => {
    throw new Error('pool unavailable password=pw123 token=abc https://notify.invalid/hidden enc:v1:abc:def:ghi ' +
      'x'.repeat(300) + '\nprivate detail')
  })
  const job = new Notifications(store, new NotificationTransport(() => Buffer.alloc(32))).job()
  await assert.rejects(async () => job.run(new AbortController().signal), (err: Error) => {
    assert.match(err.message, /^Notification queue unavailable: pool unavailable password=\*\*\* token=\*\*\*/)
    assert.doesNotMatch(err.message, /pw123|abc|notify\.invalid|hidden|private|ghi/)
    assert.ok(err.message.length <= 232)
    return true
  })
})
