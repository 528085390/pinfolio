import test from 'node:test'
import assert from 'node:assert/strict'
import { parseServices, type ServicesLedger } from '../../server/contexts/services/domain/model.js'
import { serviceImpact, type ImpactCache } from '../../server/contexts/services/domain/impact.js'
import { QueryImpact } from '../../server/contexts/services/application/impact.js'
import { ServicesUseCases } from '../../server/contexts/services/application/services-use-cases.js'
import { createServicesRoute } from '../../server/contexts/services/interfaces/http/services-route.js'

const server = { id: 'a', name: 'Alpha' }
const deploy = { service: 'api', server: 'a', path: '/api', monitor: [1] }
const raw = {
  servers: [server, { id: 'b', name: 'Beta' }],
  services: [{ id: 'api', name: 'API' }],
  deploys: [deploy, { ...deploy, server: 'b', monitor: [2] }],
}
function ledger(input: unknown): ServicesLedger {
  return { status: 'ok', path: '', raw: JSON.stringify(input), data: parseServices(input) }
}
const cache: ImpactCache = {
  hosts: raw.servers.map(s => ({ ...s, fresh: true })),
  monitors: [1, 2].map(id => ({ id, name: String(id), active: true, status: 1 })),
  assets: [{ id: 3, name: 'VM', hostId: 'A' }],
}
const query = { kind: 'host', id: 'a' } as const

test('按主机、资产、观测、服务匹配，异机信号不代表自动切换', () => {
  for (const q of [query, { kind: 'asset', id: '3' }, { kind: 'monitor', id: '1' }] as const) {
    const result = serviceImpact(q, ledger(raw), cache, 0)
    assert.equal(result.deployments.length, 1)
    assert.equal(result.deployments[0].noHealthyAlternative, false)
    assert.deepEqual(result.assets, [{ id: 3, name: 'VM' }])
    assert.deepEqual(result.alternatives, [{ service: 'api', server: 'b', hostName: 'Beta', status: 'healthy', signalOnly: true }])
  }
  const all = serviceImpact({ kind: 'service', id: 'api' }, ledger(raw), cache, 0)
  assert.equal(all.summary.affectedDeployments, 2)
  assert.equal(all.summary.singleReplicaCount, 0)
})

test('暂停、无心跳、待定、主机过期或缺失、未绑定均未知，只有明确心跳失败才异常', () => {
  for (const m of [{ active: false }, { status: undefined }, { status: 2 }, { status: 3 }, { status: 0 }]) {
    const result = serviceImpact(query, ledger(raw), { ...cache, monitors: cache.monitors.map(b => ({ ...b, ...m })) }, 0)
    assert.equal(result.deployments[0].status, m.status === 0 ? 'down' : 'unknown')
    assert.equal(result.summary.singleReplicaCount, 1)
  }
  for (const hosts of [[], [{ ...cache.hosts[0], fresh: false }]]) {
    assert.equal(serviceImpact(query, ledger(raw), { ...cache, hosts }, 0).summary.unknownStatusCount, 1)
  }
  const single = serviceImpact(query, ledger({ ...raw, deploys: [{ ...deploy, monitor: [] }] }), cache, 0)
  assert.equal(single.deployments[0].singleReplica, true)
  assert.equal(single.summary.unknownStatusCount, 1)
})

test('保留原始下标和坏引用，重复部署不计作副本', () => {
  const result = serviceImpact(query, ledger({ ...raw, deploys: [
    deploy, deploy, null, { server: 'x', service: 'y', assetId: 999, monitorId: 777 },
  ] }), cache, 0)
  assert.equal(result.summary.affectedDeployments, 1)
  assert.equal(result.summary.singleReplicaCount, 1)
  assert.deepEqual(result.warnings, ['ledger_incomplete'])
  for (const code of ['duplicate_deployment', 'invalid_row', 'unknown_server', 'unknown_service',
    'unknown_asset', 'unknown_monitor', 'missing_deploy_field']) {
    assert.ok(result.unresolved.some(i => i.code === code && i.location.startsWith('deploys[')))
  }
})

test('关联资产和主机观测可反查，但主机观测不能替代部署心跳', () => {
  const input = ledger({ ...raw, servers: [{ ...server, monitors: [1] }],
    deploys: [{ ...deploy, monitor: [], assetId: 4 }] })
  const linked = { ...cache, assets: [{ id: 4, name: 'disk' }, { id: 5, name: 'dns', monitorIds: [1] }] }
  const r = serviceImpact({ kind: 'monitor', id: '1' }, input, linked, 0)
  assert.equal(r.summary.unknownStatusCount, 1)
  assert.deepEqual(r.assets, [{ id: 4, name: 'disk' }, { id: 5, name: 'dns' }])
  assert.equal(serviceImpact({ kind: 'asset', id: '4' }, input, linked, 0).summary.affectedServices, 1)
})

test('缺失和损坏返回分级告警，目标不存在返回 null', () => {
  for (const status of ['missing', 'corrupted'] as const) {
    const r = serviceImpact({ kind: 'service', id: 'x' }, { status, path: '', reason: '' }, cache, 0)
    assert.equal(r.target, null)
    assert.deepEqual(r.warnings, [status === 'missing' ? 'services_file_missing' : 'services_file_invalid', 'target_not_found'])
  }
})

test('HTTP 拒绝空参数与非法类型，查询仅调用只读端口', async () => {
  let reads = 0
  const repo = { readLedger: async () => ledger(raw) }
  const route = createServicesRoute(new ServicesUseCases({
    ...repo, load: async () => assert.fail(), save: async () => assert.fail(), listBackups: async () => assert.fail(),
  }), new QueryImpact(repo, { readCache: async () => { reads++; return cache } }))
  for (const q of ['', 'kind=x&id=a', 'kind=host&id=%20',
    'kind=monitor&id=01', 'kind=monitor&id=1e2', 'kind=asset&id=0x1', 'kind=asset&id=0',
    'kind=asset&id=9007199254740992', 'kind=monitor&id=%201']) {
    assert.equal((await route.request('/impact?' + q)).status, 400)
  }
  const res = await route.request('/impact?kind=host&id=a')
  assert.equal(res.status, 200)
  assert.equal((await res.json()).target.name, 'Alpha')
  assert.equal(reads, 1)
})

test('非规范数字及不存在的目标均不产生关联明细', () => {
  for (const kind of ['monitor', 'asset'] as const) {
    for (const id of ['01', '03', '1e2', '0x1', '0', '999']) {
      const result = serviceImpact({ kind, id }, ledger(raw), cache, 0)
      assert.equal(result.target, null)
      assert.ok(result.warnings.includes('target_not_found'))
      assert.deepEqual([result.deployments, result.alternatives, result.assets], [[], [], []])
      assert.equal(result.summary.affectedDeployments, 0)
    }
  }
})

test('无效引用随解析器忽略，仅正安全整数缺失时报未知引用', () => {
  for (const value of [0, -1, '', ' ', '0', '-1', false, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const input = ledger({ ...raw, deploys: [{ ...deploy, assetId: value, monitorId: value, monitor: [value] }] })
    const result = serviceImpact(query, input, cache, 0)
    assert.deepEqual(result.unresolved, [])
    assert.deepEqual(result.deployments[0].monitorIds, [])
    assert.deepEqual(result.deployments[0].assetIds, [3])
    assert.equal(result.deployments[0].status, 'unknown')
  }
})

test('组合根首次查询直接读取主机配置和已有样本，不需要轮询预热', async t => {
  const fs = await import('node:fs')
  const { join } = await import('node:path')
  const dir = fs.mkdtempSync(join((await import('node:os')).tmpdir(), 'impact-'))
  process.env.PINBOARD_DATA = dir
  process.env.SERVICES_FILE = join(dir, 'services.json')
  process.env.PINBOARD_TEST_MODE = '1'
  process.env.PINBOARD_METRICS_BASE = ''
  fs.writeFileSync(join(dir, 'metrics.json'), JSON.stringify({ hosts: [{ id: 'a', label: 'Alpha' }] }))
  fs.writeFileSync(process.env.SERVICES_FILE, JSON.stringify(raw))
  const { db } = await import('../../server/db.js')
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const { createContainer } = await import('../../server/bootstrap/container.js')
  const route = createContainer({ db, dataDir: dir }).services.route
  db.exec(`
    INSERT INTO monitors(id,name,type,created_at,updated_at) VALUES(1,'api','http','a','a'),(2,'beta','http','a','a');
    INSERT INTO host_metrics(host,ts,data,received_at) VALUES('a',unixepoch(),'{}','a');
    INSERT INTO heartbeats(monitor_id,status,time) VALUES(1,1,'a'),(2,1,'a');
  `)
  for (const status of ['healthy', 'down']) {
    if (status === 'down') db.exec("INSERT INTO heartbeats(monitor_id,status,time) VALUES(1,0,'b')")
    db.exec('PRAGMA query_only=ON')
    const result = await (await route.request('/impact?kind=service&id=api')).json()
    assert.deepEqual(result.deployments.map((d: { status: string }) => d.status), [status, 'unknown'])
    assert.deepEqual(result.unresolved, [{ code: 'unknown_host', location: 'servers[1]', ref: 'b' }])
    db.exec('PRAGMA query_only=OFF')
  }
})
