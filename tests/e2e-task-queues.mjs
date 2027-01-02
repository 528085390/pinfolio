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
  // 待验收成果便签归档必须显式确认影响；确认后仍保持任务关联并标记归档。
  const blocked = await page.request.fetch(BASE + '/api/notes/' + note.id, { method: 'PATCH', data: { archived: true, version: note.version } })
  assert.equal(blocked.status(), 409)
  assert.equal((await blocked.json()).code, 'result_note_in_review')
  await api('notes/' + note.id, { archived: true, archiveConfirmed: true, version: note.version }, 'PATCH')
  const deletedNote = await api('notes', { content: prefix + '-deleted' })
  const deleted = await submit('-deleted', { resultNoteId: deletedNote.id })
  await api('notes/' + deletedNote.id, undefined, 'DELETE')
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
  // 归档成果：显示归档状态并可只读打开，不再误报不可用
  await card(archived).getByRole('button', { name: new RegExp('#' + note.id + ' · 已归档 · 只读') }).click()
  await page.locator('.modal-card').getByText('已归档 · 只读').first().waitFor()
  assert.equal(await page.locator('.modal-card textarea').count(), 0)
  await page.getByRole('button', { name: '关闭', exact: true }).first().click()
  await page.goto(BASE + '/collab')
  await card(archived).getByRole('button', { name: new RegExp('#' + note.id + ' · 已归档 · 只读') }).waitFor()
  // 真删除的成果：不可用且验收前需确认
  await card(deleted).getByText(/成果便签不可用/).waitFor()
  await approve(deleted).click()
  assert.deepEqual(dialogs, ['成果便签不可用，仍然验收？'])
  assert.equal((await api('tasks/' + deleted.id)).status, 'in_review')
  assert.deepEqual(posts, [])
  // 归档成果验收无需不可用确认，直接进入验收
  await approve(archived).click()
  await card(archived).waitFor({ state: 'detached' })
  assert.equal((await api('tasks/' + archived.id)).status, 'done')
  assert.deepEqual(dialogs, ['成果便签不可用，仍然验收？'])
  confirm = true
  for (const task of [deleted, available, summary]) {
    await approve(task).click()
    await card(task).waitFor({ state: 'detached' })
    assert.equal((await api('tasks/' + task.id)).status, 'done')
  }
  assert.deepEqual(dialogs, Array(2).fill('成果便签不可用，仍然验收？'))
  assert.deepEqual(posts, [archived, deleted, available, summary].map(task => '/api/tasks/' + task.id + '/approve'))
  await api('tasks/' + conflict.id + '/reject', { version: conflict.version, reason: 'Revise' })
  const response = page.waitForResponse(r => r.url().endsWith('/tasks/' + conflict.id + '/approve'))
  await approve(conflict).click()
  assert.equal((await response).status(), 409)
  await page.getByText('操作冲突，请刷新后重试。').waitFor()
  assert.equal((await api('tasks/' + conflict.id)).status, 'doing')
  assert.deepEqual(errors, [])
  console.log('PASS collab archived result read-only link, deleted override, live note, summary and stale version')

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

  // Issue #51: verify filter scope separation, token validity vs lease state,
  // approval target clarity, draft/refresh isolation, and EN localization at 1363x936 & 390x844.
  const agentA = await api('auth/agents', {
    name: prefix + '-AgentA',
    scopes: ['tasks:read', 'tasks:write', 'queue:claim', 'queue:report'],
    taskIds: '*',
    expiresAt: new Date(Date.now() + 600000).toISOString(),
  })
  const agentB = await api('auth/agents', {
    name: prefix + '-AgentB',
    scopes: ['tasks:read', 'tasks:write'],
    taskIds: '*',
    expiresAt: new Date(Date.now() + 600000).toISOString(),
  })
  const taskA = await api('tasks', {
    title: prefix + '-TaskA',
    assigneeKind: 'agent',
    assigneeId: agentA.id,
    queueEnabled: true,
  })
  const taskBTitle = prefix + '-TaskB'
  const taskB = await submit('-TaskB', { summary: 'Ready for review B' })
  const agentPost = async (path, token, data, idemKey) => {
    const res = await fetch(BASE + '/api/agent/' + path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        authorization: 'Bearer ' + token,
        ...(idemKey ? { 'Idempotency-Key': idemKey } : {}),
      },
      body: JSON.stringify(data),
    })
    assert.ok(res.ok, 'POST /agent/' + path + ' ' + res.status)
    return res.json()
  }
  const claimRes = await agentPost('queue/claim', agentA.token, {
    taskId: taskA.id,
    workerId: 'e2e-collab-worker',
    operationId: 'op-collab-' + Date.now(),
  }, 'collab-claim-' + Date.now())
  await agentPost('queue/attempts/' + claimRes.attemptId + '/heartbeat', agentA.token, {
    fencingEpoch: claimRes.fencingEpoch,
    leaseProof: claimRes.leaseProof,
    version: claimRes.version,
    progress: 'executing A',
  }, 'collab-hb-' + Date.now())
  await agentPost('proposals', agentA.token, {
    taskId: taskA.id,
    actionType: 'advisory',
    riskLevel: 'low',
    summary: prefix + '-proposal-A',
    evidenceRefs: [],
  })
  await agentPost('proposals', agentB.token, {
    taskId: taskB.id,
    actionType: 'advisory',
    riskLevel: 'low',
    summary: prefix + '-proposal-B',
    evidenceRefs: [],
  })

  await page.setViewportSize({ width: 1363, height: 936 })
  await page.goto(BASE + '/collab')
  await page.locator('.collab-grid').waitFor()
  // Filter card must live inside the bottom feed section, below the global overview grid.
  const filterBelowGrid = await page.evaluate(() => {
    const grid = document.querySelector('.collab-grid')
    const filter = document.querySelector('.collab-filter-card')
    if (!grid || !filter) return false
    return filter.getBoundingClientRect().top >= grid.getBoundingClientRect().bottom - 1
  })
  assert.ok(filterBelowGrid, 'Filter card must be placed below the global overview grid')
  await page.getByText('全局汇总（不受下方记录筛选影响）').waitFor()
  await page.getByText('全部待验收', { exact: true }).waitFor()
  await page.getByText('全部 Agent', { exact: true }).waitFor()
  await page.getByText('全部写入回执', { exact: true }).waitFor()
  await page.getByText('全部未关闭任务', { exact: true }).waitFor()
  await page.getByText('当前未筛选，显示全部记录').waitFor()

  // Token validity labels must be explicit and paired with actual lease/heartbeat data.
  const agentACard = page.locator('[data-agent-id="' + agentA.id + '"]')
  await agentACard.getByText('令牌有效', { exact: true }).waitFor()
  await agentACard.getByText(/租约 #1 · 运行中/).waitFor()
  await agentACard.getByText(/最近心跳：/).waitFor()
  const revokedCard = page.locator('[data-agent-id="' + grant.id + '"]')
  await revokedCard.getByText('令牌已撤销', { exact: true }).waitFor()

  // Filter by taskA exact ID: logs narrow to taskA, while review queue still shows taskB unfiltered.
  await taskInput.fill(String(taskA.id))
  const taskAActs = await refresh('筛选', '?taskId=' + taskA.id)
  assert.ok(taskAActs[0] >= 1)
  await page.locator('.collab-applied').getByText('任务 #' + taskA.id).waitFor()
  await page.locator('.collab-applied').getByRole('button', { name: '一键清空', exact: true }).waitFor()
  await card(taskB).waitFor()
  const approveB = card(taskB).getByRole('button', { name: '通过验收', exact: true })
  const approveTitle = await approveB.getAttribute('title')
  assert.ok(approveTitle && approveTitle.includes('#' + taskB.id) && approveTitle.includes(taskBTitle) && approveTitle.includes('v' + taskB.version),
    `Unexpected approve title: ${approveTitle}`)
  const descId = await approveB.getAttribute('aria-describedby')
  assert.ok(descId)
  const descText = await page.locator('#' + descId).innerText()
  assert.ok(descText.includes('#' + taskB.id) && descText.includes(taskBTitle) && descText.includes('v' + taskB.version),
    `Unexpected approve description: ${descText}`)
  // All visible progress history entries must belong to taskA.
  const actTexts = await feed.locator('.collab-item strong').allTextContents()
  assert.ok(actTexts.length >= 1 && actTexts.every(txt => txt.startsWith('#' + taskA.id + ' · ')))

  // Unsubmitted draft filter edit shows pending hint and Refresh panel keeps applied filter.
  await taskInput.fill(String(taskB.id))
  await page.getByText('筛选输入尚未应用，点击「筛选」后生效。').waitFor()
  const kept = await refresh('刷新面板', '?taskId=' + taskA.id)
  assert.deepEqual(kept, taskAActs)
  await page.locator('.collab-applied').getByText('任务 #' + taskA.id).waitFor()

  // Approve taskB while filtered by taskA: targets taskB and keeps taskA log filter applied.
  const approvePost = page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/tasks/' + taskB.id + '/approve'))
  await approveB.click()
  assert.equal((await approvePost).postDataJSON().version, taskB.version)
  await card(taskB).waitFor({ state: 'detached' })
  assert.equal((await api('tasks/' + taskB.id)).status, 'done')
  await page.locator('.collab-applied').getByText('任务 #' + taskA.id).waitFor()
  await fits('.collab-page, .collab-grid, .collab-filter-card, .collab-filters, .collab-applied, .collab-tabs')

  // One-click clear restores all streams.
  const restored = await refresh('一键清空', '')
  assert.ok(restored[2] >= 2)
  assert.equal(await taskInput.inputValue(), '')
  await page.getByText('当前未筛选，显示全部记录').waitFor()

  // Invalid non-integer ID (400) must NOT update appliedFilter and recovers cleanly on Clear.
  await taskInput.fill('abc')
  await button('筛选').click()
  await page.getByText('筛选条件须为正整数 ID。').waitFor()
  assert.equal(await page.locator('.collab-applied').count(), 0, '400 filter must not populate appliedFilter')
  await page.getByText('当前未筛选，显示全部记录').waitFor()
  await refresh('清空', '')
  await page.getByText('当前未筛选，显示全部记录').waitFor()

  // With valid taskA filter active, rejected 400 and non-400 (500) errors keep previous appliedFilter
  // and display a readable error message.
  await taskInput.fill(String(taskA.id))
  await refresh('筛选', '?taskId=' + taskA.id)
  await page.locator('.collab-applied').getByText('任务 #' + taskA.id).waitFor()
  await taskInput.fill('abc')
  await button('筛选').click()
  await page.getByText('筛选条件须为正整数 ID。').waitFor()
  await page.locator('.collab-applied').getByText('任务 #' + taskA.id).waitFor()
  assert.equal(await page.locator('.collab-applied').getByText('abc').count(), 0)

  const failUrl = BASE + '/api/collab/activities?taskId=' + taskB.id
  await page.route(failUrl, route => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"boom"}' }), { times: 1 })
  await taskInput.fill(String(taskB.id))
  await button('筛选').click()
  await page.getByText('记录加载失败，请稍后重试。').waitFor()
  await page.locator('.collab-applied').getByText('任务 #' + taskA.id).waitFor()
  assert.equal(await page.locator('.collab-applied').getByText('任务 #' + taskB.id).count(), 0)
  await refresh('加载失败，重试', '?taskId=' + taskA.id)
  await page.locator('.collab-applied').getByText('任务 #' + taskA.id).waitFor()

  // Verify 390px layout with active filter & lease metadata.
  await page.setViewportSize({ width: 390, height: 844 })
  await taskInput.fill(String(taskA.id))
  await refresh('筛选', '?taskId=' + taskA.id)
  await fits('.collab-page, .collab-grid, .collab-filter-card, .collab-filters, .collab-applied, .collab-tabs, .collab-item')
  await api('auth/agents/' + agentA.id + '/revoke', {})
  await api('auth/agents/' + agentB.id + '/revoke', {})

  // Verify English localization on /collab.
  await page.evaluate(() => localStorage.setItem('pinboard-locale', 'en'))
  await page.setViewportSize({ width: 1363, height: 936 })
  await page.goto(BASE + '/collab')
  await page.getByText('Global overview (not affected by log filters)').waitFor()
  await page.getByText('All pending review', { exact: true }).waitFor()
  await page.getByText('All Agents', { exact: true }).waitFor()
  await page.getByText('Token revoked', { exact: true }).first().waitFor()
  await page.getByText('Filter logs', { exact: true }).waitFor()
  await page.getByText('Applies only to Progress history, Security audit and Agent proposals below').waitFor()
  await page.getByText('Unfiltered — showing all records').waitFor()
  assert.deepEqual(errors, [])
  console.log('PASS Issue #51 filter scope, token vs lease labels, approval clarity, refresh isolation and EN/390px')

  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(BASE + '/today')
  await queue('Overdue').getByText('2 more · View all').waitFor()
  assert.equal(await queue('Overdue').locator('.today-priority').first().innerText(), 'High priority')
  await fits('.today-page, .today-queue, .today-entry, .today-priority, .today-count, .today-more, .today-queue h3 button')
  assert.deepEqual(errors, [])
  console.log('PASS all three collaboration feeds clear immediately and ignore a late filtered response at 390px')
} finally {
  await browser.close()
}
