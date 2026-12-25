// B2 回归：便签 / 资产长列表分页（突破 500 条静默截断，同时间戳跨页无重漏，非法参数归一化）
// 真开临时库（PINBOARD_DATA 指到 %TEMP%），绝不碰 data/pinboard.db。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { parsePageParams, paginationHeaders, DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT } from '../../server/pagination.js'
import { fetchUpToDepth, mergeUniqueById } from '../../web/lib/pagination.js'

const DIR = mkdtempSync(join(tmpdir(), 'pinfolio-pagination-'))
process.env.PINBOARD_DATA = DIR

const { run, withTransaction } = await import('../../server/db.js')
const { notesRoute } = await import('../../server/routes/notes.js')
const { assetsRoute } = await import('../../server/routes/assets.js')

after(() => { try { rmSync(DIR, { recursive: true, force: true }) } catch { /* ignore */ } })

const app = new Hono()
app.route('/api/notes', notesRoute)
app.route('/api/assets', assetsRoute)

test('parsePageParams：非法 limit / offset 安全归一化，防止负值与超大 limit DoS', () => {
  assert.deepEqual(parsePageParams(undefined, undefined), { limit: DEFAULT_PAGE_LIMIT, offset: 0 })
  assert.deepEqual(parsePageParams('', ''), { limit: DEFAULT_PAGE_LIMIT, offset: 0 })
  assert.deepEqual(parsePageParams('abc', 'xyz'), { limit: DEFAULT_PAGE_LIMIT, offset: 0 })
  assert.deepEqual(parsePageParams('NaN', 'Infinity'), { limit: DEFAULT_PAGE_LIMIT, offset: 0 })
  assert.deepEqual(parsePageParams('0', '-10'), { limit: 1, offset: 0 })
  assert.deepEqual(parsePageParams('-5', '-1'), { limit: 1, offset: 0 })
  assert.deepEqual(parsePageParams('999999', '12.9'), { limit: MAX_PAGE_LIMIT, offset: 12 })
  assert.deepEqual(parsePageParams('200.7', '50'), { limit: 200, offset: 50 })
})

test('paginationHeaders：正确计算 X-Total-Count 与 X-Has-More', () => {
  assert.deepEqual(paginationHeaders(505, 0, 500), { 'X-Total-Count': '505', 'X-Has-More': 'true' })
  assert.deepEqual(paginationHeaders(505, 500, 5), { 'X-Total-Count': '505', 'X-Has-More': 'false' })
  assert.deepEqual(paginationHeaders(500, 0, 500), { 'X-Total-Count': '500', 'X-Has-More': 'false' })
  assert.deepEqual(paginationHeaders(0, 0, 0), { 'X-Total-Count': '0', 'X-Has-More': 'false' })
})

test('mergeUniqueById：跨页重叠记录按 id 去重并保持原顺序', () => {
  const prev = [{ id: 3, v: 'a' }, { id: 2, v: 'b' }]
  const next = [{ id: 2, v: 'dup' }, { id: 1, v: 'c' }]
  assert.deepEqual(mergeUniqueById(prev, next), [
    { id: 3, v: 'a' },
    { id: 2, v: 'b' },
    { id: 1, v: 'c' },
  ])
  assert.equal(mergeUniqueById(prev, []), prev)
})

test('fetchUpToDepth：写操作后按原深度分页重拉，避免跳回第一页', async () => {
  const calls: Array<{ limit: number; offset: number }> = []
  const dataset = Array.from({ length: 12 }, (_, idx) => ({ id: idx + 1 }))
  const fetchPage = async (limit: number, offset: number) => {
    calls.push({ limit, offset })
    const items = dataset.slice(offset, offset + limit)
    return { items, total: dataset.length, hasMore: offset + items.length < dataset.length }
  }
  const res = await fetchUpToDepth(fetchPage, 9, 5)
  assert.deepEqual(calls, [
    { limit: 5, offset: 0 },
    { limit: 5, offset: 5 },
  ])
  assert.equal(res.items.length, 10)
  assert.equal(res.total, 12)
  assert.equal(res.hasMore, true)

  const calls2: Array<{ limit: number; offset: number }> = []
  const res2 = await fetchUpToDepth(async (limit, offset) => {
    calls2.push({ limit, offset })
    const items = dataset.slice(offset, offset + limit)
    return { items, total: dataset.length, hasMore: offset + items.length < dataset.length }
  }, 2, 5)
  assert.deepEqual(calls2, [{ limit: 5, offset: 0 }])
  assert.equal(res2.items.length, 5)
  assert.equal(res2.hasMore, true)
})

test('GET /api/notes：超过 500 条同时间戳记录可完整翻页，无重复无遗漏，响应保持数组结构', async () => {
  const totalInserted = 525
  const sameTs = '2026-12-25T10:00:00.000Z'
  const insertedIds: number[] = []
  withTransaction(() => {
    for (let i = 1; i <= totalInserted; i++) {
      const { id } = run(
        'INSERT INTO notes (content, pinned, archived, done, created_at, updated_at) VALUES (?, 0, 0, 0, ?, ?)',
        `note-${i}`,
        sameTs,
        sameTs,
      )
      insertedIds.push(id)
    }
  })

  // 第一页（默认 limit=500）
  const r1 = await app.request('/api/notes')
  assert.equal(r1.status, 200)
  assert.equal(r1.headers.get('X-Total-Count'), String(totalInserted))
  assert.equal(r1.headers.get('X-Has-More'), 'true')
  const page1 = await r1.json() as Array<{ id: number }>
  assert.ok(Array.isArray(page1), '响应体必须保持数组兼容格式')
  assert.equal(page1.length, 500)

  // 第二页
  const r2 = await app.request('/api/notes?limit=500&offset=500')
  assert.equal(r2.status, 200)
  assert.equal(r2.headers.get('X-Total-Count'), String(totalInserted))
  assert.equal(r2.headers.get('X-Has-More'), 'false')
  const page2 = await r2.json() as Array<{ id: number }>
  assert.equal(page2.length, 25)

  const seen = new Set([...page1.map((x) => x.id), ...page2.map((x) => x.id)])
  assert.equal(seen.size, totalInserted, '两页合并后应无重复无遗漏')
  for (const id of insertedIds) assert.ok(seen.has(id))

  // 非法参数归一化（超大 limit 被钳制到 500，负 offset 归零）
  const rBad = await app.request('/api/notes?limit=999999&offset=-50')
  assert.equal(rBad.status, 200)
  assert.equal((await rBad.json() as unknown[]).length, 500)
  assert.equal(rBad.headers.get('X-Has-More'), 'true')
})

test('GET /api/assets：超过 500 条同时间戳记录可完整翻页，无重复无遗漏，响应保持数组结构', async () => {
  const totalInserted = 512
  const sameTs = '2026-12-25T11:00:00.000Z'
  const insertedIds: number[] = []
  withTransaction(() => {
    for (let i = 1; i <= totalInserted; i++) {
      const { id } = run(
        `INSERT INTO assets (name, kind, status, location, vendor, serial, price, currency, url, notes, custom, created_at, updated_at)
         VALUES (?, 'device', 'active', '', '', '', NULL, 'CNY', '', '', '{}', ?, ?)`,
        `asset-${i}`,
        sameTs,
        sameTs,
      )
      insertedIds.push(id)
    }
  })

  // 小页长遍历测试稳定 id 排序
  const allIds: number[] = []
  let offset = 0
  const pageSize = 180
  while (true) {
    const res = await app.request(`/api/assets?limit=${pageSize}&offset=${offset}`)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('X-Total-Count'), String(totalInserted))
    const rows = await res.json() as Array<{ id: number }>
    assert.ok(Array.isArray(rows))
    allIds.push(...rows.map((r) => r.id))
    offset += rows.length
    if (res.headers.get('X-Has-More') === 'false') break
    assert.ok(rows.length > 0, 'X-Has-More=true 时不应返回空页')
  }

  assert.equal(allIds.length, totalInserted)
  assert.equal(new Set(allIds).size, totalInserted, '全量翻页无重复无遗漏')
  for (const id of insertedIds) assert.ok(allIds.includes(id))

  // 非法参数归一化
  const rBad = await app.request('/api/assets?limit=0&offset=-3')
  assert.equal(rBad.status, 200)
  assert.equal((await rBad.json() as unknown[]).length, 1)
  assert.equal(rBad.headers.get('X-Has-More'), 'true')
})
