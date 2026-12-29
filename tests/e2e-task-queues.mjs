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
  const api = async (path, data, method = data ? 'POST' : 'GET') => {
    const res = await page.request.fetch(BASE + '/api/' + path, { method, data })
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
} finally {
  await browser.close()
}
