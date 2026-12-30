import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { initMonitorTables, MonitorStore } from '../../server/monitor/store.ts'
import { extractPolicyMonitorDeps } from '../../server/monitor/policy.ts'
import { buildMonitorsPayload } from '../../server/monitor/payload.ts'
import { MonitorEngine } from '../../server/monitor/engine.ts'

function makeStore() {
  const db = new DatabaseSync(':memory:')
  initMonitorTables(db)
  return { db, store: new MonitorStore(db) }
}

test('extractPolicyMonitorDeps：无策略或无 monitorStatus 依赖时返回空', () => {
  assert.deepEqual(extractPolicyMonitorDeps(null), { ids: [], names: [] })
  assert.deepEqual(extractPolicyMonitorDeps(''), { ids: [], names: [] })
  assert.deepEqual(extractPolicyMonitorDeps('fixed-60'), { ids: [], names: [] })
  assert.deepEqual(extractPolicyMonitorDeps('adaptive-20-10'), { ids: [], names: [] })
  assert.deepEqual(extractPolicyMonitorDeps('business-hours'), { ids: [], names: [] })
  assert.deepEqual(extractPolicyMonitorDeps('{invalid json'), { ids: [], names: [] })
})

test('extractPolicyMonitorDeps：提取预设、嵌套逻辑与规则中的全部依赖 id / name', () => {
  assert.deepEqual(extractPolicyMonitorDeps('llm-on-api-up'), { ids: [3], names: [] })

  const policy = JSON.stringify({
    v: 1,
    gate: {
      when: {
        all: [
          { monitorStatus: { id: 2, is: 'UP' } },
          { not: { monitorStatus: { name: 'Gateway', is: 'DOWN' } } },
        ],
      },
    },
    interval: {
      default: 60,
      rules: [
        {
          when: { any: [{ monitorStatus: { id: '5', is: 'DOWN' } }, { monitorStatus: { id: 2, is: 'PENDING' } }] },
          interval: 15,
        },
      ],
    },
  })
  const deps = extractPolicyMonitorDeps(policy)
  assert.deepEqual(deps.ids.sort((a, b) => a - b), [2, 5])
  assert.deepEqual(deps.names, ['Gateway'])
})

test('MonitorStore 批量查询：getLatestHeartbeats 与 getRecentHeartbeatsBatch', () => {
  const { store } = makeStore()
  const m1 = store.insertMonitor({ name: 'M1', type: 'http', url: 'http://127.0.0.1:1' })
  const m2 = store.insertMonitor({ name: 'M2', type: 'http', url: 'http://127.0.0.1:2' })
  const m3 = store.insertMonitor({ name: 'M3', type: 'http', url: 'http://127.0.0.1:3' })

  const base = Date.now() - 10_000
  for (let i = 0; i < 5; i++) {
    store.recordHeartbeat({
      monitor_id: m1,
      status: i === 4 ? 0 : 1,
      ping: 10 + i,
      msg: `m1-${i}`,
      time: new Date(base + i * 1000).toISOString(),
      duration: 10,
      down_count: i === 4 ? 1 : 0,
    })
  }
  store.recordHeartbeat({
    monitor_id: m2,
    status: 1,
    ping: 22,
    msg: 'm2-0',
    time: new Date(base).toISOString(),
    duration: 22,
    down_count: 0,
  })

  // 空集合直接返回空 Map
  assert.equal(store.getLatestHeartbeats([]).size, 0)
  assert.equal(store.getRecentHeartbeatsBatch([], 10).size, 0)

  const latestSubset = store.getLatestHeartbeats([m1, m3])
  assert.equal(latestSubset.get(m1)?.msg, 'm1-4')
  assert.equal(latestSubset.get(m3), undefined)
  assert.equal(latestSubset.get(m2), undefined)

  const latestAll = store.getLatestHeartbeats()
  assert.equal(latestAll.size, 2)
  assert.equal(latestAll.get(m2)?.msg, 'm2-0')
  assert.equal(store.getLatestHeartbeats([999999]).size, 0)

  // 同一时间戳按 id DESC 决胜
  const tieTs = new Date(base + 50_000).toISOString()
  store.recordHeartbeat({
    monitor_id: m2, status: 1, ping: 11, msg: 'm2-tie-old',
    time: tieTs, duration: 11, down_count: 0,
  })
  const tieNewId = store.recordHeartbeat({
    monitor_id: m2, status: 0, ping: 99, msg: 'm2-tie-new',
    time: tieTs, duration: 99, down_count: 1,
  })
  const latestTie = store.getLatestHeartbeats()
  assert.equal(latestTie.get(m2)?.id, tieNewId)
  assert.equal(latestTie.get(m2)?.msg, 'm2-tie-new')
  assert.equal(latestTie.get(m2)?.status, 0)
  assert.equal(latestTie.get(m3), undefined)

  // 空表返回空 Map
  const empty = makeStore().store
  assert.equal(empty.getLatestHeartbeats().size, 0)

  const batch = store.getRecentHeartbeatsBatch([m1, m2, m3], 3)
  assert.deepEqual(batch.get(m1)?.map((b) => b.msg), ['m1-4', 'm1-3', 'm1-2'])
  assert.deepEqual(batch.get(m2)?.map((b) => b.msg), ['m2-tie-new', 'm2-tie-old', 'm2-0'])
  assert.deepEqual(batch.get(m3), [])
})

test('getUptime24h 与 buildMonitorsPayload：无 24h 样本返回 null、排除维护态、暂停项单独计数', () => {
  const { store } = makeStore()
  const now = Date.now()
  const freshUp = store.insertMonitor({ name: 'Fresh', type: 'http', group_name: 'G1', active: 1 })
  const oldOnly = store.insertMonitor({ name: 'OldOnly', type: 'http', group_name: 'G1', active: 1 })
  const pausedDown = store.insertMonitor({ name: 'Paused', type: 'http', group_name: 'G1', active: 0 })

  // Fresh：1 次 UP + 1 次 DOWN + 2 次 MAINTENANCE → 可用率 1/2 = 0.5（维护不计入分母）
  store.recordHeartbeat({
    monitor_id: freshUp, status: 1, ping: 10, msg: 'ok',
    time: new Date(now - 60_000).toISOString(), duration: 10, down_count: 0,
  })
  store.recordHeartbeat({
    monitor_id: freshUp, status: 0, ping: null, msg: 'fail',
    time: new Date(now - 120_000).toISOString(), duration: 0, down_count: 1,
  })
  store.recordHeartbeat({
    monitor_id: freshUp, status: 3, ping: null, msg: 'maint',
    time: new Date(now - 180_000).toISOString(), duration: 0, down_count: 0,
  })
  store.recordHeartbeat({
    monitor_id: freshUp, status: 3, ping: null, msg: 'maint',
    time: new Date(now - 240_000).toISOString(), duration: 0, down_count: 0,
  })

  // OldOnly：只有 48h 前的心跳 → 24h 可用率必须为 null，不能拿旧心跳冒充今天
  store.recordHeartbeat({
    monitor_id: oldOnly, status: 1, ping: 10, msg: 'old',
    time: new Date(now - 48 * 3600_000).toISOString(), duration: 10, down_count: 0,
  })

  // Paused：最近一次是 DOWN，但不应计入 summary.down
  store.recordHeartbeat({
    monitor_id: pausedDown, status: 0, ping: null, msg: 'down',
    time: new Date(now - 30_000).toISOString(), duration: 0, down_count: 1,
  })

  const payload = buildMonitorsPayload(store, { links: [], quick: [] })
  const byName = new Map(payload.groups.flatMap((g) => g.monitors).map((m) => [m.name, m]))

  assert.equal(byName.get('Fresh')?.uptime24, 0.5)
  assert.equal(byName.get('OldOnly')?.uptime24, null)
  assert.equal(payload.summary.total, 3)
  assert.equal(payload.summary.up, 2)
  assert.equal(payload.summary.down, 0)
  assert.equal(payload.summary.pending, 0)
  assert.equal(payload.summary.paused, 1)
  assert.equal(payload.summary.uptime24, 0.5)
})

test('MonitorEngine：无 monitorStatus 依赖时不查其它观测项心跳（避免 N² 查询）', async () => {
  const { db, store } = makeStore()
  const target = store.insertMonitor({
    name: 'NoDep',
    type: 'push',
    active: 1,
    interval: 60,
    policy_json: JSON.stringify({ v: 1, interval: { default: 60 } }),
  })
  for (let i = 0; i < 15; i++) {
    store.insertMonitor({ name: `Other-${i}`, type: 'push', active: 1 })
  }

  let singleLatestCalls = 0
  let batchLatestCalls = 0
  const origSingle = store.getLatestHeartbeat.bind(store)
  const origBatch = store.getLatestHeartbeats.bind(store)
  store.getLatestHeartbeat = (id: number) => {
    singleLatestCalls++
    return origSingle(id)
  }
  store.getLatestHeartbeats = (ids?: number[]) => {
    batchLatestCalls++
    return origBatch(ids)
  }

  const engine = new MonitorEngine({ db, store })
  // 调用内部单次执行路径验证查询次数
  await (engine as any).executeSingleProbe(target)

  // 只查自身最新心跳 1 次，0 次跨项查询
  assert.equal(singleLatestCalls, 1)
  assert.equal(batchLatestCalls, 0)
})

test('MonitorStore 批量查询走 idx_heartbeats_monitor_time 索引下推 LIMIT（无全表扫描）', () => {
  const { db, store } = makeStore()
  const planRows = db
    .prepare(
      `EXPLAIN QUERY PLAN
       SELECT * FROM heartbeats WHERE monitor_id = ? ORDER BY time DESC, id DESC LIMIT ?`
    )
    .all(1, 40) as Array<{ detail: string }>
  const details = planRows.map((r) => r.detail).join(' | ')
  assert.match(details, /idx_heartbeats_monitor_time/)
  assert.doesNotMatch(details, /SCAN heartbeats/)

  // 同一时间戳按 id 倒序返回，与单条 getRecentHeartbeats 一致
  const m1 = store.insertMonitor({ name: 'Tie', type: 'http' })
  const ts = new Date().toISOString()
  for (let i = 1; i <= 5; i++) {
    store.recordHeartbeat({
      monitor_id: m1, status: 1, ping: i, msg: `tie-${i}`,
      time: ts, duration: i, down_count: 0,
    })
  }
  const single = store.getRecentHeartbeats(m1, 3)
  const batch = store.getRecentHeartbeatsBatch([m1], 3).get(m1) ?? []
  assert.deepEqual(batch.map((b) => b.msg), ['tie-5', 'tie-4', 'tie-3'])
  assert.deepEqual(batch.map((b) => b.id), single.map((b) => b.id))
})
