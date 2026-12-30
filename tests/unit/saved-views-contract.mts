import assert from 'node:assert/strict'
import { ALLOWED_SORTS_BY_KIND, type ViewResourceKind } from '../../shared/views.js'
import { SavedViewsService } from '../../server/contexts/saved-views/application/saved-views.js'
import type { SavedViewsStore, ViewQueryPort } from '../../server/contexts/saved-views/domain/repositories.js'
import { ConflictError, ValidationError } from '../../server/shared/domain/errors.js'
import { resolveRelativeDateWindow } from '../../server/contexts/saved-views/domain/clock.js'
import { parseFilter, parsePutDashboardLayout } from '../../server/contexts/saved-views/domain/saved-view.js'

export type SavedViewsContractEnv = {
  store: SavedViewsStore
  queryPort: ViewQueryPort
  seed: {
    projectId: number
    archivedProjectId: number
    tagId: number
    secondTagId: number
    deleteNote: (id: number) => Promise<void>
    changeTask: (id: number, priority: string, status: string) => Promise<void>
    deleteTag: (id: number) => Promise<void>
    deleteProject: (id: number) => Promise<void>
    archiveProject: (id: number) => Promise<void>
    createTask: (t: {
      title: string
      status?: string
      priority?: string
      dueDate?: string | null
      dueAt?: string | null
      projectId?: number | null
      description?: string
    }) => Promise<number>
    createNote: (n: { content: string; tagIds?: number[]; pinned?: boolean; done?: boolean; archived?: boolean }) => Promise<number>
    createInbox: (i: { title: string; content: string; sourceType?: string; priority?: string; status?: string; tags?: string[]; capturedAt: string }) => Promise<number>
    createAsset: (a: { name: string; status?: string; kind?: string; expiresAt?: string | null; tagIds?: number[] }) => Promise<number>
    createMonitor: (m: { name: string; type?: string; group?: string; active?: boolean; lastStatus?: number | null; missing?: boolean; waitingFirst?: boolean }) => Promise<number>
    recordHeartbeat: (b: { monitorId: number; status: number; ping: number | null; time: string }) => Promise<void>
  }
}

export async function runSavedViewsContractSuite(env: SavedViewsContractEnv) {
  let clock = new Date('2026-12-27T15:59:59.000Z') // 上海 2026-12-27 23:59:59 (周日)
  const svc = new SavedViewsService(env.store, env.queryPort, {
    now: () => clock,
    timeZone: 'Asia/Shanghai',
  })

  // 1. 参数校验与防注入 / 互斥
  assert.throws(() => parseFilter('task', { duePreset: 'today', dueFrom: '2026-12-27' }), ValidationError)
  assert.throws(() => parseFilter('task', { dueMode: 'relative', dueFrom: '2026-12-27' }), ValidationError)
  assert.throws(() => parseFilter('task', { dueMode: 'fixed', duePreset: 'next7d' }), ValidationError)
  assert.throws(() => parseFilter('task', { dueMode: 'fixed', dueFrom: '2026-12-30', dueTo: '2026-12-20' }), ValidationError)
  assert.throws(() => parseFilter('task', { sql: "1=1; DROP TABLE tasks;--" } as any), ValidationError)
  assert.throws(() => parseFilter('note', { tagIds: ['1; DROP TABLE notes'] } as any), ValidationError)
  assert.throws(() => parseFilter('asset', { expiryPreset: 'next7d', expiryTo: '2026-12-31' }), ValidationError)
  assert.throws(() => parseFilter('inbox', { datePreset: 'today', dateFrom: '2026-12-01' }), ValidationError)
  assert.throws(() => parseFilter('monitor', { states: ['invalid_state'] } as any), ValidationError)
  assert.deepEqual(parseFilter('monitor', { type: 'json-query' }), { type: 'json-query' })
  assert.deepEqual(parseFilter('monitor', { type: 'real-browser' }), { type: 'real-browser' })
  assert.deepEqual(parseFilter('monitor', { type: 'keyword' }), { type: 'keyword' })
  assert.deepEqual(parseFilter('monitor', { type: 'grpc' }), { type: 'grpc' })
  assert.deepEqual(parseFilter('monitor', { type: 'ping' }), { type: 'ping' })
  assert.deepEqual(parseFilter('monitor', { type: 'dns' }), { type: 'dns' })
  assert.throws(() => parseFilter('task', JSON.parse('{"__proto__":{"polluted":true}}')), ValidationError)
  assert.throws(() => parsePutDashboardLayout({
    version: 1,
    widgets: Array.from({ length: 13 }, (_, i) => ({ viewId: i + 1, layoutOrder: i })),
  }), ValidationError)

  // 2. 冻结时钟：上海午夜与 ISO 周界
  const sunLate = resolveRelativeDateWindow('this_week', new Date('2026-12-27T15:59:59.000Z'), 'Asia/Shanghai')
  assert.equal(sunLate.today, '2026-12-27')
  assert.equal(sunLate.dateFrom, '2026-12-21') // 周一
  assert.equal(sunLate.dateTo, '2026-12-27') // 周日

  const monEarly = resolveRelativeDateWindow('this_week', new Date('2026-12-27T16:00:00.000Z'), 'Asia/Shanghai')
  assert.equal(monEarly.today, '2026-12-28') // 跨上海午夜即为周一
  assert.equal(monEarly.dateFrom, '2026-12-28')
  assert.equal(monEarly.dateTo, '2027-01-03')

  // 3. 合成数据：65 任务 + 505 便签 + 资产 + 收件箱 + 监控
  const taskIds: number[] = []
  for (let i = 0; i < 64; i++) {
    taskIds.push(await env.seed.createTask({
      title: `Filler Task ${i}`,
      priority: i % 2 === 0 ? 'normal' : 'low',
      status: 'todo',
      dueDate: '2027-03-01',
    }))
  }
  const targetTaskId = await env.seed.createTask({
    title: 'Holiday High Target 100%_raw',
    priority: 'high',
    status: 'todo',
    dueDate: '2026-12-30',
    projectId: env.seed.projectId,
    description: 'special literal %_! token',
  })
  // 已完成与已取消任务绝不误列逾期
  await env.seed.createTask({ title: 'Done past', status: 'done', priority: 'high', dueDate: '2026-12-01' })
  await env.seed.createTask({ title: 'Cancelled past', status: 'cancelled', priority: 'high', dueDate: '2026-12-01' })
  await env.seed.createTask({ title: 'Overdue open', status: 'todo', priority: 'normal', dueDate: '2026-12-26' })
  await env.seed.createTask({ title: 'Due tonight Shanghai', status: 'todo', priority: 'normal', dueAt: '2026-12-27T15:59:59.500Z' })
  await env.seed.createTask({ title: 'Due after midnight Shanghai', status: 'todo', priority: 'normal', dueAt: '2026-12-27T16:30:00.000Z' })
  await env.seed.createTask({ title: 'Fixed Jan Task', status: 'todo', priority: 'low', dueDate: '2027-01-15' })

  const next7View = await svc.createView({
    name: 'Holiday High Next7d',
    icon: 'flag',
    resourceKind: 'task',
    filter: {
      priorities: ['high'],
      projectId: env.seed.projectId,
      dueMode: 'relative',
      duePreset: 'next7d',
      q: '%_!',
    },
    sort: 'queue',
    pinned: true,
    favorite: true,
  })
  const next7Res = await svc.queryResults(next7View.id, { limit: '20' })
  assert.equal(next7Res.total, 1)
  assert.equal(next7Res.items.length, 1)
  assert.equal(next7Res.items[0]!.id, targetTaskId)

  // 逾期视图排除 done/cancelled
  const overdueView = await svc.createView({
    name: 'Overdue Only',
    resourceKind: 'task',
    filter: { dueMode: 'relative', duePreset: 'overdue' },
  })
  const overdueRes = await svc.queryResults(overdueView.id, {})
  assert.deepEqual(overdueRes.items.map((r) => r.title), ['Overdue open'])

  // 跨上海午夜验证 today 窗口动态重算 & 固定日期不漂移
  const todayView = await svc.createView({
    name: 'Today Tasks',
    resourceKind: 'task',
    filter: { dueMode: 'relative', duePreset: 'today' },
  })
  const fixedView = await svc.createView({
    name: 'Fixed Jan',
    resourceKind: 'task',
    filter: { dueMode: 'fixed', dueFrom: '2027-01-10', dueTo: '2027-01-20' },
  })
  clock = new Date('2026-12-27T15:59:59.000Z')
  const todayBefore = await svc.queryResults(todayView.id, {})
  assert.ok(todayBefore.items.some((r) => r.title === 'Due tonight Shanghai'))
  assert.ok(!todayBefore.items.some((r) => r.title === 'Due after midnight Shanghai'))
  const fixedBefore = await svc.queryResults(fixedView.id, {})
  assert.equal(fixedBefore.total, 1)

  clock = new Date('2026-12-27T16:00:01.000Z')
  const todayAfter = await svc.queryResults(todayView.id, {})
  assert.ok(!todayAfter.items.some((r) => r.title === 'Due tonight Shanghai'))
  assert.ok(todayAfter.items.some((r) => r.title === 'Due after midnight Shanghai'))
  const fixedAfter = await svc.queryResults(fixedView.id, {})
  assert.equal(fixedAfter.total, 1)
  assert.equal(fixedAfter.items[0]!.title, 'Fixed Jan Task')

  // 4. 505 便签：标签命中旧便签（不在前 500 条）+ 翻页不重不漏
  const oldNoteId = await env.seed.createNote({ content: 'Old tagged knowledge needle', tagIds: [env.seed.tagId] })
  for (let i = 0; i < 504; i++) {
    await env.seed.createNote({ content: `Bulk note ${i}`, tagIds: i < 2 ? [env.seed.tagId] : [env.seed.secondTagId] })
  }
  const noteView = await svc.createView({
    name: 'Dev Notes',
    icon: 'tag',
    resourceKind: 'note',
    filter: { tagIds: [env.seed.tagId], archived: '0' },
    sort: 'newest',
  })
  const notePage1 = await svc.queryResults(noteView.id, { limit: '2' })
  assert.equal(notePage1.total, 3)
  assert.equal(notePage1.hasMore, true)
  assert.ok(notePage1.nextCursor)
  const notePage2 = await svc.queryResults(noteView.id, { limit: '2', cursor: notePage1.nextCursor! })
  assert.equal(notePage2.total, 3)
  assert.equal(notePage2.hasMore, false)
  const seenNoteIds = [...notePage1.items, ...notePage2.items].map((r) => Number(r.id))
  assert.equal(new Set(seenNoteIds).size, 3)
  assert.ok(seenNoteIds.includes(oldNoteId))
  const probe = await svc.queryResults(noteView.id, { checkId: String(oldNoteId), limit: '1' })
  assert.equal(probe.total, 3)
  assert.notEqual(probe.items[0].id, oldNoteId)
  assert.equal(probe.matches, true)
  assert.equal(notePage1.matches, undefined)
  await assert.rejects(svc.queryResults(noteView.id, { checkId: '0' }), ValidationError)

  // 5. 收件箱视图：来源 + 标签 + 文本
  await env.seed.createInbox({ title: 'API capture', content: 'body alpha', sourceType: 'agent', tags: ['docs'], capturedAt: '2026-12-27T10:00:00.000Z' })
  await env.seed.createInbox({ title: 'Web capture', content: 'body beta', sourceType: 'web', tags: ['other'], capturedAt: '2026-12-27T11:00:00.000Z' })
  const inboxView = await svc.createView({
    name: 'Agent Docs Inbox',
    resourceKind: 'inbox',
    filter: { status: 'pending', sourceType: 'agent', tags: ['docs'], q: 'alpha' },
  })
  const inboxRes = await svc.queryResults(inboxView.id, {})
  assert.equal(inboxRes.total, 1)
  assert.equal(inboxRes.items[0]!.title, 'API capture')

  // 6. 资产视图：未来 30 日到期（排除 retired）+ 非法日期
  await env.seed.createAsset({ name: 'Soon Domain', status: 'active', expiresAt: '2027-01-10', tagIds: [env.seed.tagId] })
  await env.seed.createAsset({ name: 'Retired Soon', status: 'retired', expiresAt: '2027-01-10', tagIds: [env.seed.tagId] })
  await env.seed.createAsset({ name: 'Far Domain', status: 'active', expiresAt: '2027-06-10' })
  await env.seed.createAsset({ name: 'Bad Date Asset', status: 'active', expiresAt: '2026-02-30' })
  await env.seed.createAsset({ name: 'Bad NonLeap Asset', status: 'active', expiresAt: '2026-02-29' })
  await env.seed.createAsset({ name: 'Good Leap Asset', status: 'active', expiresAt: '2024-02-29' })
  await env.seed.createAsset({ name: 'Bad ZeroYear Asset', status: 'active', expiresAt: '0000-01-01' })
  await env.seed.createAsset({ name: 'Bad Text Asset', status: 'active', expiresAt: 'soon' })
  const assetView = await svc.createView({
    name: 'Renewals 30d',
    resourceKind: 'asset',
    filter: { expiryMode: 'relative', expiryPreset: 'next30d', tagIds: [env.seed.tagId] },
    sort: 'expires_asc',
  })
  const assetRes = await svc.queryResults(assetView.id, {})
  assert.equal(assetRes.total, 1)
  assert.equal(assetRes.items[0]!.name, 'Soon Domain')

  const invalidDateView = await svc.createView({
    name: 'Invalid Expiry',
    resourceKind: 'asset',
    filter: { expiryMode: 'relative', expiryPreset: 'invalid' },
  })
  const invalidDateRes = await svc.queryResults(invalidDateView.id, {})
  assert.equal(invalidDateRes.total, 4)
  assert.deepEqual(
    invalidDateRes.items.map((r) => r.name).sort(),
    ['Bad Date Asset', 'Bad NonLeap Asset', 'Bad Text Asset', 'Bad ZeroYear Asset'],
  )

  // 7. 监控视图：down + missing 精确筛选、空心跳 unknown、同时间戳按 id DESC 决胜、pending/waiting_first 优先级与 sv1 摘要变更 409
  await env.seed.createMonitor({ name: 'Healthy API', group: 'prod', active: true, lastStatus: 1 })
  await env.seed.createMonitor({ name: 'Down API', group: 'prod', active: true, lastStatus: 0 })
  await env.seed.createMonitor({ name: 'Missing Cron', type: 'push', group: 'prod', active: true, lastStatus: 1, missing: true })
  await env.seed.createMonitor({ name: 'Paused Job', group: 'prod', active: false, lastStatus: 0 })
  const unknownMonId = await env.seed.createMonitor({ name: 'NoBeat API', group: 'edge', active: true, lastStatus: null })
  const tieMonId = await env.seed.createMonitor({ name: 'Tie API', group: 'edge', active: true, lastStatus: null })
  const tieTs = '2026-12-27T15:05:00.000Z'
  await env.seed.recordHeartbeat({ monitorId: tieMonId, status: 1, ping: 15, time: tieTs })
  await env.seed.recordHeartbeat({ monitorId: tieMonId, status: 2, ping: 88, time: tieTs })
  await env.seed.createMonitor({ name: 'Waiting Push', type: 'push', group: 'edge', active: true, lastStatus: null, waitingFirst: true })

  const edgeView = await svc.createView({
    name: 'Edge Monitors',
    resourceKind: 'monitor',
    filter: { groups: ['edge'] },
    sort: 'id_asc',
  })
  const edgeRes = await svc.queryResults(edgeView.id, {})
  const edgeById = new Map(edgeRes.items.map((r) => [Number(r.id), r]))
  assert.equal(edgeById.get(unknownMonId)?.displayState, 'unknown')
  assert.equal(edgeById.get(unknownMonId)?.status, null)
  assert.equal(edgeById.get(unknownMonId)?.ping, null)
  assert.equal(edgeById.get(unknownMonId)?.lastTime, null)
  assert.equal(edgeById.get(tieMonId)?.displayState, 'pending')
  assert.equal(edgeById.get(tieMonId)?.status, 2)
  assert.equal(edgeById.get(tieMonId)?.ping, 88)
  assert.equal(edgeById.get(tieMonId)?.lastTime, tieTs)
  assert.equal(edgeRes.items.find((r) => r.name === 'Waiting Push')?.displayState, 'waiting_first')

  // 最新心跳变更影响默认状态排序时，sv1 续页游标必须返回 409 stale
  const edgeStatusView = await svc.createView({
    name: 'Edge By Status',
    resourceKind: 'monitor',
    filter: { groups: ['edge'] },
    sort: 'status_severity',
  })
  const edgeP1 = await svc.queryResults(edgeStatusView.id, { limit: '2' })
  assert.ok(edgeP1.nextCursor)
  await env.seed.recordHeartbeat({ monitorId: unknownMonId, status: 0, ping: 999, time: '2026-12-27T15:10:00.000Z' })
  await assert.rejects(svc.queryResults(edgeStatusView.id, { cursor: edgeP1.nextCursor! }), { code: 'view_cursor_stale', status: 409 })
  const edgeAfterFlip = await svc.queryResults(edgeStatusView.id, {})
  assert.equal(edgeAfterFlip.items[0]?.id, unknownMonId)
  assert.equal(edgeAfterFlip.items[0]?.displayState, 'down')
  assert.equal(edgeAfterFlip.items[0]?.ping, 999)

  const monView = await svc.createView({
    name: 'Alerts Down/Missing',
    resourceKind: 'monitor',
    filter: { states: ['down', 'missing'], groups: ['prod'] },
  })
  const monRes = await svc.queryResults(monView.id, {})
  assert.equal(monRes.total, 2)
  assert.deepEqual(monRes.items.map((r) => r.name).sort(), ['Down API', 'Missing Cron'])

  for (const [view, page] of [[next7View, next7Res], [inboxView, inboxRes], [assetView, assetRes], [monView, monRes]] as const) {
    const id = String(page.items[0].id)
    assert.equal((await svc.queryResults(view.id, { checkId: id })).matches, true)
    assert.equal((await svc.queryResults(view.id, { checkId: '9999999' })).matches, false)
  }

  // 8. 首页布局：增改排序、乐观锁 409、删除视图自动解除组件且不删源数据
  const layout0 = await svc.getDashboardLayout()
  assert.equal(layout0.version, 1)
  assert.equal(layout0.widgets.length, 0)

  const layout1 = await svc.putDashboardLayout({
    version: 1,
    widgets: [
      { viewId: next7View.id, layoutOrder: 0, presentation: 'compact', limit: 5 },
      { viewId: noteView.id, layoutOrder: 1, presentation: 'list', limit: 2 },
    ],
  })
  assert.equal(layout1.version, 2)
  assert.equal(layout1.widgets.length, 2)
  assert.equal(layout1.widgets[0]!.presentation, 'compact')

  // 旧版本并发写 layout 返回 409
  await assert.rejects(() => svc.putDashboardLayout({ version: 1, widgets: [] }), ConflictError)

  // 复制视图校验 name（拒绝 \0 / 孤立代理对）& 旧版本 PATCH 返回 409
  await assert.rejects(() => svc.duplicateView(next7View.id, { name: 'bad\0name' }), ValidationError)
  await assert.rejects(() => svc.duplicateView(next7View.id, { name: 'bad\uD800name' }), ValidationError)
  const copied = await svc.duplicateView(next7View.id, { name: 'Holiday Copy' })
  assert.equal(copied.resourceKind, 'task')
  assert.equal(copied.name, 'Holiday Copy')
  const updated = await svc.updateView(next7View.id, { version: next7View.version, name: 'Holiday Renamed' })
  assert.equal(updated.version, next7View.version + 1)
  await assert.rejects(() => svc.updateView(next7View.id, { version: 1, name: 'Stale Write' }), ConflictError)

  await verifyPaging(env)
  // 9. 删除引用标签 → 标失效且不静默退化为全量记录
  await env.seed.deleteTag(env.seed.tagId)
  await assert.rejects(svc.queryResults(noteView.id, { cursor: notePage1.nextCursor }), ConflictError)
  const staleNoteRes = await svc.queryResults(noteView.id, {})
  assert.equal(staleNoteRes.stale, true)
  assert.equal(staleNoteRes.total, 0)
  assert.equal((await svc.queryResults(noteView.id, { checkId: String(oldNoteId) })).matches, false)
  assert.equal(staleNoteRes.items.length, 0)
  assert.ok(staleNoteRes.issues.some((i) => i.code === 'missing_tag' && i.refId === env.seed.tagId))

  // 归档项目 → warning 提示但仍可查任务
  await env.seed.archiveProject(env.seed.projectId)
  const archivedProjRes = await svc.queryResults(updated.id, {})
  assert.equal(archivedProjRes.stale, false)
  assert.ok(archivedProjRes.issues.some((i) => i.code === 'archived_project'))
  assert.equal(archivedProjRes.total, 1)

  // 删除项目 → error stale
  await env.seed.deleteProject(env.seed.projectId)
  const deletedProjRes = await svc.queryResults(updated.id, {})
  assert.equal(deletedProjRes.stale, true)
  assert.equal(deletedProjRes.items.length, 0)
  assert.ok(deletedProjRes.issues.some((i) => i.code === 'missing_project'))

  // 删除视图只解除首页组件，不删源任务/便签
  await svc.deleteView(updated.id, updated.version)
  const layoutAfterDel = await svc.getDashboardLayout()
  assert.equal(layoutAfterDel.widgets.length, 1)
  assert.equal(layoutAfterDel.widgets[0]!.viewId, noteView.id)
  assert.ok(layoutAfterDel.version > layout1.version)

  // 同组相邻移动必须同时核对两个版本，位置相同也要持久化。
  const create = (name: string, pinned = true, favorite = true) =>
    svc.createView({ resourceKind: 'monitor', name, pinned, favorite, filter: {} })
  const a = await create('A')
  const b = await create('B')
  const c = await create('C')
  const outside = await create('D', true, false)
  const group = async () => (await svc.listViews('monitor')).items.filter(v => v.pinned && v.favorite)
  const move = (version: number, neighborId: number, neighborVersion: number, direction = 'before') =>
    svc.moveView(c.id, { version, neighborId, neighborVersion, direction })
  await assert.rejects(move(1, a.id, 1), ConflictError)
  await assert.rejects(move(1, outside.id, 1, 'after'), ConflictError)
  await assert.rejects(move(1, b.id, 1, 'left'), ValidationError)
  await assert.rejects(move(1, b.id, 2), ConflictError)
  assert.deepEqual(await group(), [a, b, c])
  const race = await Promise.allSettled([move(1, b.id, 1), move(1, b.id, 1)])
  assert.equal(race.filter(r => r.status === 'fulfilled').length, 1)
  assert.ok(race.some(r => r.status === 'rejected' && r.reason instanceof ConflictError))
  const first = await group()
  assert.deepEqual(first.map(v => v.name), ['A', 'C', 'B'])
  await move(first[1].version, a.id, first[0].version)
  const second = await group()
  assert.deepEqual(second.map(v => v.name), ['C', 'A', 'B'])
  await assert.rejects(move(1, a.id, second[1].version, 'after'), ConflictError)
  await move(second[0].version, a.id, second[1].version, 'after')
  assert.deepEqual((await group()).map(v => v.name), ['A', 'C', 'B'])
  assert.deepEqual(await svc.getView(outside.id), outside)
}

async function verifyPaging({ store, queryPort, seed }: SavedViewsContractEnv) {
  let clock = new Date('2026-12-27T15:59:59.000Z')
  const svc = new SavedViewsService(store, queryPort, { now: () => clock })
  const q = 'Paging37-'
  const tasks: number[] = [], notes: number[] = []
  for (let i = 1; i <= 25; i++) {
    const name = q + i
    tasks.push(await seed.createTask({ title: name, dueDate: i % 2 ? '2026-12-28' : null }))
    notes.push(await seed.createNote({ content: name, pinned: i % 3 === 0, done: i % 4 === 0 }))
    await seed.createInbox({ title: name, content: name, capturedAt: clock.toISOString() })
    await seed.createAsset({ name, expiresAt: i % 2 ? '2027-01-01' : null })
    await seed.createMonitor({ name, active: i % 2 === 0 })
  }

  // 每种排序都用一次性读取作对照，包括空键、同键、升降混排与重复续页。
  const first = async (resourceKind: ViewResourceKind, sort: string, filter = {}) => {
    const view = await svc.createView({ name: q + resourceKind + sort, resourceKind, sort, filter: { q, ...filter } })
    const page = await svc.queryResults(view.id, {})
    assert.equal(page.total, 25)
    assert.equal(page.items.length, 20)
    assert.ok(page.nextCursor)
    return { id: view.id, cursor: page.nextCursor, page }
  }
  const stale = ({ id, cursor }: { id: number; cursor: string }) =>
    assert.rejects(svc.queryResults(id, { cursor }), { code: 'view_cursor_stale', status: 409 })
  const ids = (items: Record<string, unknown>[]) => items.map(item => Number(item.id))
  for (const kind of Object.keys(ALLOWED_SORTS_BY_KIND) as ViewResourceKind[]) {
    for (const sort of ALLOWED_SORTS_BY_KIND[kind]) {
      const { id, cursor, page } = await first(kind, sort)
      const all = await svc.queryResults(id, { limit: '50' })
      const next = () => svc.queryResults(id, { cursor, checkId: String(page.items[0].id) })
      const [second, repeat] = await Promise.all([next(), next()])
      assert.deepEqual(second, repeat)
      assert.equal(second.matches, true)
      assert.equal(second.hasMore, false)
      assert.equal(second.nextCursor, null)
      const got = ids([...page.items, ...second.items])
      assert.deepEqual(got, ids(all.items))
      assert.equal(new Set(got).size, 25)
    }
  }

  // 续页可以调整 limit，不相关的写入不会打断遍历。
  const bulk = await svc.createView({ name: 'bulk', resourceKind: 'note', sort: 'newest', filter: { q } })
  const prefetched = await svc.queryResults(bulk.id, { limit: '7' })
  await seed.createNote({ content: 'unrelated note' })
  const paged = [...prefetched.items]
  let cursor = prefetched.nextCursor
  while (cursor) {
    const next = await svc.queryResults(bulk.id, { cursor, limit: '5' })
    assert.ok(next.items.length && paged.length < notes.length)
    paged.push(...next.items)
    cursor = next.nextCursor
  }
  assert.deepEqual(ids(paged), [...notes].reverse())

  const task = await first('task', 'newest')
  const note = await first('note', 'newest')
  const updated = await first('task', 'updated_desc')
  const queue = await first('task', 'queue', { statuses: ['todo'] })
  const inbox = await first('inbox', 'captured_asc', { dateMode: 'relative', datePreset: 'last7d' })
  const asset = await first('asset', 'expires_asc')
  const monitor = await first('monitor', 'id_asc')
  const twin = await first('task', 'newest')
  await stale({ id: twin.id, cursor: task.cursor })
  await stale({ ...task, cursor: task.cursor.slice(0, -1) + (task.cursor.endsWith('A') ? 'B' : 'A') })
  await assert.rejects(svc.queryResults(task.id, { cursor: 'o:20' }), ConflictError)
  await assert.rejects(svc.queryResults(task.id, { cursor: 'sv1:bad' }), ValidationError)

  // 同一自然日的逾期边界沿用首屏时刻，刷新才纳入刚逾期的任务。
  const overdue = await svc.createView({
    name: 'Clock', resourceKind: 'task', filter: { q: 'Tick-', dueMode: 'relative', duePreset: 'overdue' },
  })
  for (const ms of ['000', '100', '500']) {
    await seed.createTask({ title: 'Tick-' + ms, dueAt: '2026-12-27T15:59:58.' + ms + 'Z' })
  }
  await seed.createTask({ title: 'Tick-later', dueAt: '2026-12-27T15:59:59.500Z' })
  const initial = await svc.queryResults(overdue.id, { limit: '2' })
  assert.equal(initial.total, 3)
  clock = new Date('2026-12-27T15:59:59.900Z')
  const rest = await svc.queryResults(overdue.id, { cursor: initial.nextCursor! })
  assert.equal(rest.total, 3)
  assert.equal(rest.items.length, 1)
  assert.equal((await svc.queryResults(overdue.id, {})).total, 4)
  const sameDay = await svc.queryResults(inbox.id, { cursor: inbox.cursor })
  assert.equal(sameDay.asOf, inbox.page.asOf)
  assert.deepEqual(sameDay.resolvedWindow, inbox.page.resolvedWindow)
  clock = new Date('2026-12-27T16:00:00.000Z')
  await stale(inbox) // 跨日但 25 条仍全命中
  assert.equal((await svc.queryResults(inbox.id, {})).total, 25)

  // 优先级使未读记录前移，随后已读记录移出筛选。
  await seed.changeTask(tasks[1], 'high', 'todo')
  await stale(queue)
  await stale(updated)
  assert.equal((await svc.queryResults(updated.id, {})).items[0].id, tasks[1])
  const reordered = await first('task', 'queue', { statuses: ['todo'] })
  assert.equal(reordered.page.items[0].id, tasks[1])
  await seed.changeTask(tasks[1], 'high', 'doing')
  await stale(reordered)
  assert.equal((await svc.queryResults(reordered.id, {})).total, 24)
  const beforeInsert = await first('task', 'newest')
  const newest = await seed.createTask({ title: q + 26 })
  await stale(beforeInsert)
  await seed.deleteNote(notes.at(-1)!)
  await stale(note)
  for (const [id, expected] of [[task.id, [...tasks, newest].reverse()], [note.id, notes.slice(0, -1).reverse()]] as const) {
    const a = await svc.queryResults(id, {})
    const b = await svc.queryResults(id, { cursor: a.nextCursor! })
    assert.equal(a.total, expected.length)
    assert.equal(b.total, expected.length)
    assert.deepEqual(ids([...a.items, ...b.items]), expected)
  }
  // 等量增删、尾部新增及仅改版本都必须可检测。
  const beforeSwap = await svc.queryResults(note.id, {})
  await seed.deleteNote(notes[0])
  await seed.createNote({ content: q + 'replacement' })
  await stale({ id: note.id, cursor: beforeSwap.nextCursor! })
  const beforeDelete = await svc.queryResults(note.id, {})
  await seed.deleteNote(Number(beforeDelete.items.at(-1)!.id))
  await stale({ id: note.id, cursor: beforeDelete.nextCursor! })
  await seed.createMonitor({ name: q + 'last' })
  await stale(monitor)
  await seed.createAsset({ name: q + 'first', expiresAt: '2026-01-01' })
  await stale(asset)
  const edited = await first('inbox', 'priority_desc')
  await svc.updateView(edited.id, { version: 1, sort: 'captured_desc', filter: { q } })
  await stale(edited)
  const renamed = await svc.queryResults(edited.id, {})
  await svc.updateView(edited.id, { version: 2, name: 'renamed' })
  await stale({ id: edited.id, cursor: renamed.nextCursor! })
}
