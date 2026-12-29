import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { CHROME } from '../tools/chrome-path.mjs'
import { BASE } from './env.mjs'
import { login } from './login.mjs'

const browser = await chromium.launch({ executablePath: CHROME })
try {
  const page = await browser.newPage({ locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(9000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await login(page, BASE, { pin: false })
  const api = async (path, data, method = data ? 'POST' : 'GET', headers) => {
    const res = await page.request.fetch(BASE + '/api/' + path, { method, data, headers })
    assert.ok(res.ok(), method + ' ' + path + ' ' + res.status())
    return res.json()
  }
  const prefix = 'Queue-' + Date.now()
  const submit = async (label, payload) => {
    const task = await api('tasks', { title: prefix + label })
    return api('tasks/' + task.id + '/submit', { version: task.version, ...payload })
  }
  const note = await api('notes', { content: prefix })
  const archived = await submit('-archived', { resultNoteId: note.id })
  await api('notes/' + note.id, { archived: true }, 'PATCH')
  const available = await submit('-available', { resultNoteId: (await api('notes', { content: prefix + '-live' })).id })
  const summary = await submit('-summary', { summary: 'Delivered' })
  const conflict = await submit('-conflict', { summary: 'Stale' })
  const card = task => page.locator('.collab-grid section').first().locator('.collab-item', { hasText: '#' + task.id + ' ·' })
  const approve = task => card(task).getByRole('button', { name: '通过验收' })
  const dialogs = [], posts = []
  let confirm = false
  page.on('dialog', async dialog => {
    dialogs.push(dialog.message())
    await (confirm ? dialog.accept() : dialog.dismiss())
  })
  page.on('request', req => {
    if (req.method() === 'POST' && req.url().endsWith('/approve')) posts.push(new URL(req.url()).pathname)
  })
  await page.goto(BASE + '/collab')
  await card(archived).getByText(/成果便签不可用/).waitFor()
  await approve(archived).click()
  assert.deepEqual(dialogs, ['成果便签不可用，仍然验收？'])
  assert.equal((await api('tasks/' + archived.id)).status, 'in_review')
  assert.deepEqual(posts, [])
  confirm = true
  for (const task of [archived, available, summary]) {
    await approve(task).click()
    await card(task).waitFor({ state: 'detached' })
    assert.equal((await api('tasks/' + task.id)).status, 'done')
  }
  assert.deepEqual(dialogs, Array(2).fill('成果便签不可用，仍然验收？'))
  assert.deepEqual(posts, [archived, available, summary].map(task => '/api/tasks/' + task.id + '/approve'))
  await api('tasks/' + conflict.id + '/reject', { version: conflict.version, reason: 'Revise' })
  const response = page.waitForResponse(r => r.url().endsWith('/tasks/' + conflict.id + '/approve'))
  await approve(conflict).click()
  assert.equal((await response).status(), 409)
  await page.getByText('操作冲突，请刷新后重试。').waitFor()
  assert.equal((await api('tasks/' + conflict.id)).status, 'doing')
  assert.deepEqual(errors, [])
  console.log('PASS collab approval cancellation, override, live note, summary and stale version')

  // 同一 runner 中工作流回归可能已留下逾期项，补齐到七条，最先创建高优先级。
  const previous = await api('tasks?view=overdue')
  assert.ok(previous.items.length <= 1)
  const highTitle = prefix + '-high-' + 'A'.repeat(75)
  await api('tasks', { title: highTitle, priority: 'high', dueDate: '2023-01-01' })
  for (let i = previous.items.length + 1; i < 7; i++) {
    await api('tasks', { title: prefix + '-' + i, dueDate: '2020-01-0' + i })
  }
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date())
  await api('tasks', { title: prefix + '-today', dueDate: today })
  const button = name => page.getByRole('button', { name, exact: true })
  const queue = name => page.locator('.today-queue').filter({ has: button(name) })
  const fits = async selector => {
    const widths = await page.locator(selector).evaluateAll(nodes => nodes.filter(n =>
      n.scrollWidth > n.clientWidth + 1 || n.getBoundingClientRect().right > innerWidth + 1 ||
      n.getBoundingClientRect().left < -1 || !n.clientWidth).map(n => n.className))
    assert.deepEqual(widths, [])
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  }
  await page.goto(BASE + '/today')
  const overdue = queue('逾期')
  await overdue.getByText('还有 2 条 · 查看更多').waitFor()
  assert.equal(await overdue.locator('.today-count').innerText(), '7')
  assert.equal(await overdue.locator('.today-entry').count(), 5)
  assert.equal(await overdue.locator('.today-entry > span').first().innerText(), highTitle)
  assert.equal(await overdue.locator('.today-priority').first().innerText(), '高优先级')
  await page.setViewportSize({ width: 390, height: 844 })
  for (const [name, filter, label] of [['逾期','view=overdue','逾期'], ['待办','status=todo','待办'], ['今日截止','view=today','今天']]) {
    if (name !== '逾期') await page.goto(BASE + '/today')
    const expected = await api('tasks?' + filter)
    assert.equal(await queue(name).locator('.today-count').innerText(), String(expected.items.length))
    assert.equal(await queue(name).locator('.today-priority').count(), Math.min(expected.items.length,5))
    await fits('.today-page, .today-queue, .today-entry, .today-priority, .today-count, .today-more, .today-queue h3 button')
    const get = page.waitForResponse(r => r.url() === BASE + '/api/tasks?' + filter)
    await (name === '逾期' ? queue(name).locator('.today-more') : button(name)).click()
    assert.equal((await get).status(), 200)
    await page.locator('.tasks-page .ib-row').first().waitFor()
    assert.equal(await page.locator('.task-toolbar').getByRole('button', { name: label, exact: true }).getAttribute('aria-pressed'), 'true')
    assert.deepEqual(await page.locator('.tasks-page .ib-row strong').allTextContents(),
      expected.items.map(t => '#' + t.id + ' · ' + t.title))
    await fits('.tasks-page, .task-toolbar, .task-toolbar .btn')
  }
  assert.deepEqual(errors, [])
  console.log('PASS 7 overdue, 5 shown, 2 more, priority, matching queue links and 390px layout')

  const grant = await api('auth/agents', { name: prefix, scopes: ['tasks:read'], taskIds: [conflict.id],
    expiresAt: new Date(Date.now() + 600000).toISOString() })
  await api('agent/proposals', { taskId: conflict.id, actionType: 'advisory', riskLevel: 'low',
    summary: prefix + '-proposal', evidenceRefs: [] }, 'POST', { authorization: 'Bearer ' + grant.token })
  await page.goto(BASE + '/collab')
  const agentInput = page.getByPlaceholder('按 Agent ID 筛选')
  const taskInput = page.getByPlaceholder('按任务 ID 筛选')
  const feed = page.locator('.collab-tabs + .proj-card')
  const streams = ['activities', 'audit', 'proposals']
  const suffix = '?agentId=' + grant.id + '&taskId=' + archived.id
  const refresh = async (action, query) => {
    const responses = streams.map(stream => page.waitForResponse(r =>
      r.url() === BASE + '/api/collab/' + stream + query && r.request().method() === 'GET'))
    await button(action).click()
    return Promise.all((await Promise.all(responses)).map(async response => {
      assert.equal(response.status(), 200)
      return (await response.json()).items.length
    }))
  }
  const checkStreams = async counts => {
    for (const [i, label] of ['业务进度流','安全审计流','结构化建议'].entries()) {
      await page.locator('.collab-tabs button', { hasText: label }).click()
      await feed.waitFor()
      assert.equal(await feed.locator('.collab-item').count(), counts[i], label)
      await fits('.collab-page, .collab-filters, .collab-filters .btn, .collab-tabs, .collab-tabs .btn')
    }
  }
  await feed.waitFor()
  const fillFilters = async () => {
    await agentInput.fill(String(grant.id))
    await taskInput.fill(String(archived.id))
  }
  await fillFilters()
  const empty = await refresh('筛选', suffix)
  assert.deepEqual(empty, [0,0,0])
  await checkStreams(empty)
  const full = await refresh('清空', '')
  assert.ok(full.every(n => n > 0))
  assert.equal(await agentInput.inputValue(), '')
  assert.equal(await taskInput.inputValue(), '')
  await checkStreams(full)
  await feed.getByText(prefix + '-proposal').waitFor()

  // 暂扣真实筛选响应，等清空后的全量结果已显示再交给页面。
  const release = Promise.withResolvers()
  const url = BASE + '/api/collab/activities' + suffix
  await page.route(url, async route => {
    const response = await route.fetch()
    await release.promise
    await route.fulfill({ response })
  }, { times: 1 })
  await fillFilters()
  const held = page.waitForRequest(r => r.url() === url)
  await button('筛选').click()
  await held
  assert.deepEqual(await refresh('清空', ''), full)
  await feed.getByText(prefix + '-proposal').waitFor()
  const late = page.waitForResponse(r => r.url() === url)
  release.resolve()
  await (await late).finished()
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  await checkStreams(full)
  await api('auth/agents/' + grant.id + '/revoke', {})
  await page.evaluate(() => localStorage.setItem('pinboard-locale', 'en'))
  await page.goto(BASE + '/today')
  await queue('Overdue').getByText('2 more · View all').waitFor()
  assert.equal(await queue('Overdue').locator('.today-priority').first().innerText(), 'High priority')
  await fits('.today-page, .today-queue, .today-entry, .today-priority, .today-count, .today-more, .today-queue h3 button')
  assert.deepEqual(errors, [])
  console.log('PASS all three collaboration feeds clear immediately and ignore a late filtered response at 390px')
} finally {
  await browser.close()
}
