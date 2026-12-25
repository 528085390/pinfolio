import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MONITORS_CACHE_TTL_MS,
  fetchMonitorsShared,
  resetMonitorsSharedCache,
} from '../../web/lib/monitors.ts'
import type { MonitorsPayload } from '../../web/lib/api'

function payload(up: number): MonitorsPayload {
  return {
    kuma: { base: 'http://127.0.0.1:7788', slug: 'obs', title: '观测台' },
    updatedAt: new Date(1_000_000).toISOString(),
    summary: { total: 1, up, down: 0, pending: 0, paused: 0, uptime24: 1 },
    groups: [],
    quick: [],
  }
}

test('fetchMonitorsShared：并发去重与短 TTL 缓存命中', async () => {
  resetMonitorsSharedCache()
  let calls = 0
  let clock = 10_000

  let resolveFirst!: (p: MonitorsPayload) => void
  const fetcher = () => {
    calls++
    if (calls === 1) {
      return new Promise<MonitorsPayload>((r) => { resolveFirst = r })
    }
    return Promise.resolve(payload(calls))
  }

  const p1 = fetchMonitorsShared(false, fetcher, () => clock)
  const p2 = fetchMonitorsShared(false, fetcher, () => clock)
  assert.equal(calls, 1)

  resolveFirst(payload(1))
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(r1.summary.up, 1)
  assert.equal(r2.summary.up, 1)

  // TTL 内直接复用缓存
  clock += MONITORS_CACHE_TTL_MS - 1
  const r3 = await fetchMonitorsShared(false, fetcher, () => clock)
  assert.equal(calls, 1)
  assert.equal(r3.summary.up, 1)

  // TTL 过期后重新拉取
  clock += 2
  const r4 = await fetchMonitorsShared(false, fetcher, () => clock)
  assert.equal(calls, 2)
  assert.equal(r4.summary.up, 2)
})

test('fetchMonitorsShared：force=true 绕过缓存，且失败结果不被缓存', async () => {
  resetMonitorsSharedCache()
  let calls = 0
  const clock = 50_000

  const okFetcher = async () => {
    calls++
    return payload(calls)
  }

  const r1 = await fetchMonitorsShared(false, okFetcher, () => clock)
  assert.equal(r1.summary.up, 1)
  const r2 = await fetchMonitorsShared(true, okFetcher, () => clock)
  assert.equal(r2.summary.up, 2)
  assert.equal(calls, 2)

  // 失败后下一次非强制调用仍会重试
  resetMonitorsSharedCache()
  let attempts = 0
  const flakyFetcher = async () => {
    attempts++
    if (attempts === 1) throw new Error('boom')
    return payload(9)
  }
  await assert.rejects(() => fetchMonitorsShared(false, flakyFetcher, () => clock), /boom/)
  const recovered = await fetchMonitorsShared(false, flakyFetcher, () => clock)
  assert.equal(attempts, 2)
  assert.equal(recovered.summary.up, 9)
})

test('fetchMonitorsShared：慢速非 force 请求后到达不得覆盖较新的 force 缓存', async () => {
  resetMonitorsSharedCache()
  const clock = 100_000
  let resolveSlow!: (p: MonitorsPayload) => void
  let resolveFast!: (p: MonitorsPayload) => void

  const slowP = fetchMonitorsShared(
    false,
    () => new Promise<MonitorsPayload>((r) => { resolveSlow = r }),
    () => clock,
  )
  const fastP = fetchMonitorsShared(
    true,
    () => new Promise<MonitorsPayload>((r) => { resolveFast = r }),
    () => clock,
  )

  // force 请求先完成，写入 up=20
  resolveFast(payload(20))
  assert.equal((await fastP).summary.up, 20)

  // 慢速旧请求后到达（返回 up=1），不得把缓存覆写回旧值
  resolveSlow(payload(1))
  assert.equal((await slowP).summary.up, 1)

  const cached = await fetchMonitorsShared(false, async () => payload(99), () => clock)
  assert.equal(cached.summary.up, 20)
})

test('fetchMonitorsShared：resetMonitorsSharedCache 推进水位，防止在途请求回填旧会话数据', async () => {
  resetMonitorsSharedCache()
  const clock = 200_000
  let resolveOld!: (p: MonitorsPayload) => void

  const oldP = fetchMonitorsShared(
    false,
    () => new Promise<MonitorsPayload>((r) => { resolveOld = r }),
    () => clock,
  )

  // 模拟 401 登出清空缓存
  resetMonitorsSharedCache()

  // 旧会话响应晚到，不得写入共享缓存
  resolveOld(payload(7))
  await oldP

  let calls = 0
  const fresh = await fetchMonitorsShared(false, async () => {
    calls++
    return payload(42)
  }, () => clock)
  assert.equal(calls, 1)
  assert.equal(fresh.summary.up, 42)
})
