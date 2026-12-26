// A4 回归：指定代理时禁止无提示直连，出口/协议矩阵统一校验，心跳记录实际出口与配置版本。
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { getHttpDispatcher, outboundConfigVersion, resolveOutbound, validateOutboundForProbe } from '../../server/monitor/outbound.ts'
import { probeHttp } from '../../server/monitor/probes/http.ts'
import { MonitorEngine } from '../../server/monitor/engine.ts'
import { initMonitorTables, MonitorStore } from '../../server/monitor/store.ts'
import type { OutboundConfig } from '../../server/monitor/types.ts'

const socks = 'socks5h://127.0.0.1:10808'

// 仅为本文件的回环测试服务器显式放行。
process.env.PINFOLIO_PROBE_ALLOWLIST = '127.0.0.1'

test('validateOutboundForProbe：出口与协议矩阵', () => {
  const direct: OutboundConfig = { mode: 'direct', proxy: null }
  const proxy: OutboundConfig = { mode: 'proxy', proxy: socks }
  const missing: OutboundConfig = { mode: 'proxy', proxy: null }

  // 跟随/固定直连
  for (const mode of ['follow', 'direct', null] as const) {
    const r = validateOutboundForProbe(resolveOutbound(mode, direct), 'http')
    assert.equal(r.ok, true)
    assert.equal(r.mode, 'direct')
  }
  // 固定代理 + 全局直连 → 仍走代理，缺配置必须阻断
  const pinned = validateOutboundForProbe(resolveOutbound('proxy', direct), 'http')
  assert.equal(pinned.ok, false)
  if (!pinned.ok) assert.match(pinned.error, /已阻止直连/)

  // 跟随全局代理但代理地址为空 → HTTP 也必须阻断
  for (const type of ['http', 'port', 'ssh'] as const) {
    const r = validateOutboundForProbe(resolveOutbound('follow', missing), type)
    assert.equal(r.ok, false)
    if (!r.ok) assert.match(r.error, /已阻止直连/)
  }

  // socks5 / socks5h 支持三种探针
  for (const proto of ['socks5h://127.0.0.1:10808', 'socks5://127.0.0.1:10808']) {
    for (const type of ['http', 'port', 'ssh'] as const) {
      assert.equal(validateOutboundForProbe(resolveOutbound('follow', { mode: 'proxy', proxy: proto }), type).ok, true)
    }
  }

  // http / https 代理只支持 HTTP 探针，TCP / SSH 明确拒绝
  for (const proto of ['http://127.0.0.1:8080', 'https://127.0.0.1:8443']) {
    const cfg: OutboundConfig = { mode: 'proxy', proxy: proto }
    assert.equal(validateOutboundForProbe(resolveOutbound('follow', cfg), 'http').ok, true)
    for (const type of ['port', 'ssh'] as const) {
      const r = validateOutboundForProbe(resolveOutbound('follow', cfg), type)
      assert.equal(r.ok, false)
      if (!r.ok) assert.match(r.error, /不支持 TCP \/ SSH/)
    }
  }

  // 非法协议 / 非法地址
  assert.equal(validateOutboundForProbe(resolveOutbound('follow', { mode: 'proxy', proxy: 'ftp://127.0.0.1:21' }), 'http').ok, false)
  assert.equal(validateOutboundForProbe(resolveOutbound('follow', { mode: 'proxy', proxy: 'not-a-url' }), 'http').ok, false)
})

test('outboundConfigVersion：模式或代理变化换版本，凭据变化不换版本，绝不回显凭据', () => {
  const a = outboundConfigVersion({ mode: 'proxy', proxy: 'socks5h://user:pw1@127.0.0.1:10808' })
  const b = outboundConfigVersion({ mode: 'proxy', proxy: 'socks5h://user:pw2@127.0.0.1:10808' })
  const c = outboundConfigVersion({ mode: 'proxy', proxy: socks })
  const d = outboundConfigVersion({ mode: 'direct', proxy: socks })
  assert.equal(a, b)
  assert.equal(a, c)
  assert.notEqual(a, d)
  assert.ok(a && !a.includes('pw1') && a.length === 12)
})

const testUrl = new URL('https://1.1.1.1')
const signal = new AbortController().signal

test('getHttpDispatcher：固定代理缺地址时抛错，不给 fetch 留直连后门', async () => {
  const direct = await getHttpDispatcher(resolveOutbound('direct', { mode: 'direct', proxy: null }), testUrl, signal)
  await direct.destroy()
  await assert.rejects(
    () => getHttpDispatcher({ mode: 'proxy', proxy: null, reason: 'pinned:proxy' }, testUrl, signal),
    /已阻止直连/,
  )
})

test('probeHttp：代理模式缺配置时不发默认 fetch，目标收到零次请求', async () => {
  let hits = 0
  const target = http.createServer((_req, res) => { hits++; res.writeHead(200); res.end('ok') })
  await new Promise<void>((r) => target.listen(0, '127.0.0.1', r))
  const port = (target.address() as AddressInfo).port
  try {
    const monitor = {
      id: 1, name: 't', type: 'http' as const, group_name: '', active: 1,
      interval: 60, timeout: 5, maxretries: 1, url: 'http://127.0.0.1:' + port,
      keyword: null, invert_keyword: 0, accepted_statuscodes: '200-299',
      hostname: null, port: null, ssh_username: null, ssh_password: null,
      ssh_private_key: null, ssh_passphrase: null, ssh_auth_method: null,
      ssh_command: null, push_token: null, outbound_mode: 'proxy' as const,
      policy_json: null, description: '', created_at: '', updated_at: '',
    }
    const result = await probeHttp(monitor, resolveOutbound('proxy', { mode: 'direct', proxy: null }))
    assert.equal(result.status, 0)
    assert.match(result.msg, /已阻止直连/)
    assert.equal(hits, 0)
  } finally {
    await new Promise<void>((r) => target.close(() => r()))
  }
})

test('MonitorEngine：跟随/固定直连/固定代理/缺配置跨模式切换，历史心跳能辨别实际出口', async () => {
  let hits = 0
  const target = http.createServer((_req, res) => { hits++; res.writeHead(200); res.end('ok') })
  await new Promise<void>((r) => target.listen(0, '127.0.0.1', r))
  const port = (target.address() as AddressInfo).port

  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON')
  initMonitorTables(db)
  const store = new MonitorStore(db)
  let globalOutbound: OutboundConfig = { mode: 'proxy', proxy: null }
  const engine = new MonitorEngine({ db, store, getGlobalOutbound: () => globalOutbound })
  const httpId = store.insertMonitor({
    name: 'Local HTTP', type: 'http', url: 'http://127.0.0.1:' + port, outbound_mode: 'follow', active: 1,
  })
  const portId = store.insertMonitor({
    name: 'Local Port', type: 'port', hostname: '127.0.0.1', port, outbound_mode: 'follow', active: 1,
  })

  try {
    // 1. 全局代理但缺配置 → 目标零次请求
    const r1 = await engine.probeNow(httpId)
    assert.equal(r1.status, 0)
    assert.match(r1.msg, /已阻止直连/)
    assert.equal(hits, 0)
    const b1 = store.getLatestHeartbeat(httpId)
    assert.equal(b1!.outbound_mode, 'proxy')
    assert.equal(b1!.outbound_result, 'blocked')
    assert.ok(b1!.outbound_version)

    // 2. 切全局直连 → 正常探测，记为 direct/ok
    globalOutbound = { mode: 'direct', proxy: null }
    const r2 = await engine.probeNow(httpId)
    assert.equal(r2.status, 1)
    assert.equal(hits, 1)
    const b2 = store.getLatestHeartbeat(httpId)
    assert.equal(b2!.outbound_mode, 'direct')
    assert.equal(b2!.outbound_result, 'ok')
    assert.notEqual(b2!.outbound_version, b1!.outbound_version)

    // 3. 固定代理到死端口 → 明确失败，仍不直连
    store.updateMonitor(httpId, { outbound_mode: 'proxy' })
    globalOutbound = { mode: 'direct', proxy: null }
    const r3 = await engine.probeNow(httpId)
    assert.equal(r3.status, 0)
    assert.equal(hits, 1)
    const b3 = store.getLatestHeartbeat(httpId)
    assert.equal(b3!.outbound_mode, 'proxy')
    assert.equal(b3!.outbound_result, 'blocked')

    // 4. 端口探针 + http 代理 → 不支持，阻断且不发起 TCP 连接
    globalOutbound = { mode: 'proxy', proxy: 'http://127.0.0.1:8080' }
    const r4 = await engine.probeNow(portId)
    assert.equal(r4.status, 0)
    assert.match(r4.msg, /不支持 TCP \/ SSH/)
    assert.equal(store.getLatestHeartbeat(portId)!.outbound_result, 'blocked')

    // 5. 回看历史：从心跳字段能区分实际出口
    const beats = [...store.getRecentHeartbeats(httpId, 10)].reverse()
    assert.deepEqual(beats.map((b) => b.outbound_mode), ['proxy', 'direct', 'proxy'])
    assert.deepEqual(beats.map((b) => b.outbound_result), ['blocked', 'ok', 'blocked'])
  } finally {
    engine.stop()
    await new Promise<void>((r) => target.close(() => r()))
    db.close()
  }
})

test('代理地址大小写与前导空白：getHttpDispatcher 与矩阵校验结果一致', async () => {
  const { assertSocksProxy } = await import('../../server/monitor/outbound.ts')
  const { buildConnectOptions } = await import('../../server/monitor/probes/ssh.ts')
  const { probePort } = await import('../../server/monitor/probes/port.ts')

  for (const raw of ['  SOCKS5H://127.0.0.1:10808  ', '  Socks5://127.0.0.1:10808 ']) {
    const outbound = { mode: 'proxy' as const, proxy: raw, reason: 'pinned:proxy' }
    assert.equal(validateOutboundForProbe(outbound, 'http').ok, true, raw)
    assert.equal(validateOutboundForProbe(outbound, 'port').ok, true, raw)
    assert.equal(validateOutboundForProbe(outbound, 'ssh').ok, true, raw)
    await (await getHttpDispatcher(outbound, testUrl, signal)).destroy()
    assert.equal(assertSocksProxy(raw), raw.trim())
  }
  const upperHttp = { mode: 'proxy' as const, proxy: '  HTTP://127.0.0.1:8080  ', reason: 'pinned:proxy' }
  assert.equal(validateOutboundForProbe(upperHttp, 'http').ok, true)
  await (await getHttpDispatcher(upperHttp, testUrl, signal)).destroy()
  assert.equal(validateOutboundForProbe(upperHttp, 'port').ok, false)

  // probePort / probeSsh 直连调用路径纵深防御：http 代理不得发起 TCP / SSH 连接
  const monitor = {
    id: 1, name: 't', type: 'port' as const, group_name: '', active: 1,
    interval: 60, timeout: 5, maxretries: 1, url: null,
    keyword: null, invert_keyword: 0, accepted_statuscodes: '200-299',
    hostname: '127.0.0.1', port: 9, ssh_username: 'u', ssh_password: 'p',
    ssh_private_key: null, ssh_passphrase: null, ssh_auth_method: 'password',
    ssh_command: 'true', push_token: null, outbound_mode: 'proxy' as const,
    policy_json: null, description: '', created_at: '', updated_at: '',
  }
  const portRes = await probePort(monitor, upperHttp)
  assert.equal(portRes.status, 0)
  assert.match(portRes.msg, /不支持 TCP \/ SSH/)
  await assert.rejects(() => buildConnectOptions({ ...monitor, type: 'ssh' }, 5000, upperHttp), /不支持 TCP \/ SSH/)
})

test('outboundConfigVersion：非法代理 URL 不把原始串（可能含凭据）纳入哈希', () => {
  const bad = outboundConfigVersion({ mode: 'proxy', proxy: 'not a url://user:TOPSECRET@host' })
  const other = outboundConfigVersion({ mode: 'proxy', proxy: '???://another:CREDENTIAL@host2' })
  const plainInvalid = outboundConfigVersion({ mode: 'proxy', proxy: 'totally-invalid' })
  assert.equal(bad, plainInvalid)
  assert.equal(other, plainInvalid)
  assert.equal(bad?.length, 12)
  assert.notEqual(bad, outboundConfigVersion({ mode: 'direct', proxy: null }))
})
