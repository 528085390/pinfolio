// e2e-today-dispatch.mjs — Issue #50 + #53 浏览器端到端验收
// #50：Today 顶部「待执行/执行中/待我验收」状态区、执行中含无截止日期任务、不含已取消、
//      200+ 字超长标题 1-2 行预览不挤垮其他队列、1363×936 / 1280×800 / 390×844 零横向溢出、队列待领取标记。
// #53：Today 收录→查看→转待办同屏选 Agent + 截止 + 显式 auto-claim（默认关）+ 折叠高级策略 + 确认摘要、
//      受限 Agent 禁用 auto-claim、丢响应幂等重试、回执显示指派与队列状态、390px/1280px 长文可滚动主按钮可见。
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { API, BASE } from './env.mjs'
import { CHROME } from '../tools/chrome-path.mjs'
import { login } from './login.mjs'

const browser = await chromium.launch({ executablePath: CHROME || undefined, headless: true })
try {
  const page = await browser.newPage({ viewport: { width: 1363, height: 936 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(12000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await login(page, BASE, { pin: false })

  const api = async (path, data, method = data ? 'POST' : 'GET', headers = {}) => {
    const res = await page.request.fetch(API + path, { method, data, headers })
    assert.ok(res.ok(), `${method} ${path} -> ${res.status()} ${await res.text()}`)
    return res.json()
  }

  const assertNoOverflow = async (label, selectors) => {
    const issues = await page.evaluate((sels) => {
      const bad = []
      if (document.documentElement.scrollWidth > window.innerWidth + 1) {
        bad.push(`document(${document.documentElement.scrollWidth}>${window.innerWidth})`)
      }
      for (const sel of sels) {
        for (const el of document.querySelectorAll(sel)) {
          const r = el.getBoundingClientRect()
          if (el.scrollWidth > el.clientWidth + 2) bad.push(`scroll:${sel}`)
          if (r.width > 0 && (r.right > window.innerWidth + 2 || r.left < -2)) bad.push(`clip:${sel}`)
        }
      }
      return bad
    }, selectors)
    assert.deepEqual(issues, [], `Horizontal overflow at ${label}: ${issues.join(', ')}`)
  }

  // 1. 准备夹具：两个 220+ 字标题待验收 + 5 条短标题待办 + 1 个无截止日期 Agent 执行中 + 1 个待领取队列 + 1 个已取消
  const stamp = Date.now()
  const future = new Date(Date.now() + 3600_000).toISOString()
  const proj = await api('/projects', { name: `I5053-Proj-${stamp}` })
  const readOnlyAgent = await api('/auth/agents', {
    name: `I53ReadOnly-${stamp}`,
    scopes: ['tasks:read'],
    taskIds: '*',
    expiresAt: future,
  })
  const workerAgent = await api('/auth/agents', {
    name: `I53Worker-${stamp}`,
    scopes: ['tasks:read', 'tasks:write', 'queue:claim', 'queue:report'],
    taskIds: '*',
    expiresAt: future,
  })

  const longA = (`长标题验收A-${stamp}-` + '超长任务描述测试用于验证首页卡片仅预览两行而不挤垮首屏其他队列'.repeat(8)).slice(0, 200)
  const longB = (`长标题验收B-${stamp}-` + 'ABCDEFGHIJ'.repeat(23)).slice(0, 200)
  assert.equal(longA.length, 200)
  assert.equal(longB.length, 200)

  const reviewA = await api('/tasks', { title: longA, priority: 'high' })
  await api(`/tasks/${reviewA.id}/submit`, { version: reviewA.version, summary: 'Done A' })
  const reviewB = await api('/tasks', { title: longB })
  await api(`/tasks/${reviewB.id}/submit`, { version: reviewB.version, summary: 'Done B' })

  for (let i = 1; i <= 5; i++) {
    await api('/tasks', { title: `短待办-${i}-${stamp}` })
  }

  // 无截止日期 Agent 任务（入队 -> 领取 -> 执行中）
  const runningTask = await api('/tasks', {
    title: `Agent执行中无截止-${stamp}`,
    assigneeKind: 'agent',
    assigneeId: workerAgent.id,
    queueEnabled: true,
  })
  await api('/agent/queue/claim', { taskId: runningTask.id, workerId: 'e2e-i50' }, 'POST', {
    Authorization: 'Bearer ' + workerAgent.token,
    'Idempotency-Key': `i50-claim-${stamp}`,
  })

  // 待领取任务（设高优先级与早期截止日期，避免共享 CI 实例中排在 5 条预览之外）
  const queuedTask = await api('/tasks', {
    title: `队列待领取-${stamp}`,
    priority: 'high',
    dueDate: '2019-01-01',
    assigneeKind: 'agent',
    assigneeId: workerAgent.id,
    queueEnabled: true,
  })

  // 已取消任务（不得计入执行中/待执行）
  const cancelledTask = await api('/tasks', { title: `已取消-${stamp}` })
  await api(`/tasks/${cancelledTask.id}/cancel`, { version: cancelledTask.version })

  const [todoRes, runningRes, recoveryRes, manualRes, queuedRes, reviewRes] = await Promise.all([
    api('/tasks?status=todo&limit=1'),
    api('/tasks?execution=running&limit=1'),
    api('/tasks?execution=recovery&limit=1'),
    api('/tasks?execution=manual&limit=1'),
    api('/tasks?execution=queued&limit=1'),
    api('/tasks?view=in_review&limit=1'),
  ])

  // 2. Issue #50：1363×936、1280×800、390×844 检查密度、计数、2行截断、零横向溢出
  const todaySelectors = ['.today-page', '.today-status-strip', '.today-status-pill', '.today-queue', '.today-entry', '.today-entry-title']
  await page.goto(BASE + '/today')
  await page.locator('.today-status-strip').waitFor()
  // 收起示例，检查快捷收录保持可用
  const collapseBtn = page.locator('.today-guide').getByRole('button', { name: '收起' })
  if (await collapseBtn.count()) await collapseBtn.click()
  await page.locator('.ib-capture textarea').waitFor()

  for (const vp of [
    { width: 1363, height: 936, label: '1363x936' },
    { width: 1280, height: 800, label: '1280x800' },
    { width: 390, height: 844, label: '390x844' },
  ]) {
    await page.setViewportSize({ width: vp.width, height: vp.height })
    await page.goto(BASE + '/today')
    await page.locator('.today-status-pill', { hasText: '执行中' }).locator('strong', { hasText: String(runningRes.total) }).waitFor()
    await page.locator('.today-status-pill', { hasText: '待恢复' }).locator('strong', { hasText: String(recoveryRes.total) }).waitFor()
    await page.locator('.today-status-pill', { hasText: '人工处理中' }).locator('strong', { hasText: String(manualRes.total) }).waitFor()
    await page.locator('.today-status-pill', { hasText: '待领取' }).locator('strong', { hasText: String(queuedRes.total) }).waitFor()
    await page.locator('.today-status-pill', { hasText: '待执行' }).locator('strong', { hasText: String(todoRes.total) }).waitFor()
    await page.locator('.today-status-pill', { hasText: '待我验收' }).locator('strong', { hasText: String(reviewRes.total) }).waitFor()

    const doingQueue = page.locator('.today-queue').filter({ has: page.getByRole('button', { name: '执行中', exact: true }) })
    await doingQueue.locator('.today-entry', { hasText: `Agent执行中无截止-${stamp}` }).waitFor()

    const todoQueue = page.locator('.today-queue').filter({ has: page.getByRole('button', { name: '待办', exact: true }) })
    const queuedRow = todoQueue.locator('.today-entry', { hasText: `队列待领取-${stamp}` })
    await queuedRow.waitFor()
    await queuedRow.getByText('待领取', { exact: true }).waitFor()

    // 验证 220+ 字长标题 visually clamped <= 2 lines (~46px) 且 innerText/title 完整保留
    const reviewQueue = page.locator('.today-queue').filter({ has: page.getByRole('button', { name: '待我验收', exact: true }) })
    const longSpan = reviewQueue.locator('.today-entry-title').filter({ hasText: `长标题验收A-${stamp}` })
    await longSpan.waitFor()
    const metrics = await longSpan.evaluate(el => ({
      height: el.getBoundingClientRect().height,
      text: el.textContent,
      title: el.getAttribute('title'),
    }))
    assert.ok(metrics.height <= 46, `${vp.label}: long title height ${metrics.height}px exceeds 2 lines`)
    assert.equal(metrics.text, longA)
    assert.equal(metrics.title, longA)

    await assertNoOverflow(vp.label, todaySelectors)
  }

  // 点击顶部「执行中」直达 /tasks?execution=running 过滤列表，含有效租约无截止日期任务、不含已取消
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.locator('.today-status-pill', { hasText: '执行中' }).click()
  await page.waitForURL(BASE + '/tasks?execution=running')
  assert.equal(await page.getByLabel('执行阶段').inputValue(), 'running')
  await page.locator('.tasks-page .ib-row', { hasText: `Agent执行中无截止-${stamp}` }).waitFor()
  assert.equal(await page.locator('.tasks-page .ib-row', { hasText: `已取消-${stamp}` }).count(), 0)

  // 英文界面检查 #50 新增文案
  await page.evaluate(() => localStorage.setItem('pinboard-locale', 'en'))
  await page.goto(BASE + '/today')
  assert.equal(await page.locator('.today-status-strip').getAttribute('aria-label'), 'Task status overview')
  await page.locator('.today-status-strip .today-status-pill', { hasText: 'To do' }).waitFor()
  await page.locator('.today-status-strip .today-status-pill', { hasText: 'Running' }).waitFor()
  await page.locator('.today-status-strip .today-status-pill', { hasText: 'Awaiting my review' }).waitFor()
  await assertNoOverflow('en-today-1280', todaySelectors)
  await page.evaluate(() => localStorage.removeItem('pinboard-locale'))

  // 3. Issue #53：从 Today 收录→View item→转待办同屏完成选 Agent + auto-claim + 截止 + 项目 + 高级策略
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto(BASE + '/today')
  const capTitle = `I53-Dispatch-${stamp}`
  const longBody = 'Long inbox body paragraph for scrolling check. '.repeat(25)
  await page.getByLabel('粘贴链接或文字').fill(longBody)
  await page.getByLabel('标题（可选）').fill(capTitle)
  await page.getByRole('button', { name: '收录', exact: true }).click()
  await page.getByText('已收录，查看记录').click()

  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: '转待办', exact: true }).click()

  // 默认：由我处理、无 auto-claim 开关、原始正文折叠、主按钮「创建待办」
  assert.equal(await dialog.getByLabel('负责人').inputValue(), 'owner')
  assert.equal(await dialog.getByLabel('允许该 Agent 自动领取').count(), 0)
  assert.equal(await dialog.locator('.ib-origin-preview').getAttribute('open'), null)
  await dialog.getByRole('button', { name: '创建待办', exact: true }).waitFor()

  // 选只读 Agent：展示权限，auto-claim 禁用且未勾选
  await dialog.getByLabel('负责人').selectOption(String(readOnlyAgent.id))
  const roClaim = dialog.getByLabel('允许该 Agent 自动领取')
  assert.equal(await roClaim.isDisabled(), true)
  assert.equal(await roClaim.isChecked(), false)
  await dialog.getByText(/缺少 tasks:write 或 queue:claim/).waitFor()

  // 切到可领取 Agent：auto-claim 默认关闭，显式勾选后按钮变为「创建并启用自动领取」
  await dialog.getByLabel('负责人').selectOption(String(workerAgent.id))
  const wkClaim = dialog.getByLabel('允许该 Agent 自动领取')
  assert.equal(await wkClaim.isDisabled(), false)
  assert.equal(await wkClaim.isChecked(), false)
  await dialog.getByRole('button', { name: '创建待办', exact: true }).waitFor()
  await wkClaim.check()
  await dialog.getByRole('button', { name: '创建并启用自动领取', exact: true }).waitFor()

  // 展开高级策略并设置截止日期与项目
  await dialog.locator('.ib-advanced-policy summary').click()
  await dialog.getByLabel('重试策略').selectOption('safe_readonly')
  await dialog.getByLabel('租约时长（秒）').fill('600')
  await dialog.getByLabel('自动重试上限').fill('2')
  await dialog.getByLabel('截止方式').selectOption('date')
  await dialog.getByLabel('截止时间', { exact: true }).fill('2027-03-01')
  await dialog.locator('.ib-proj-option', { hasText: `#${proj.id} I5053-Proj-${stamp}` }).locator('input').check()
  await dialog.locator('.ib-dispatch-summary').getByText(`I53Worker-${stamp}`).waitFor()
  await dialog.locator('.ib-dispatch-summary').getByText(/租约 600s/).waitFor()
  await dialog.locator('.ib-dispatch-summary').getByText('2027-03-01').waitFor()

  // 1280×800 & 390×844 检查无横向溢出且主按钮可达
  await assertNoOverflow('i53-dialog-1280', ['.ib-detail', '.ib-dispatch-box', '.ib-target-preview'])
  await page.setViewportSize({ width: 390, height: 844 })
  await assertNoOverflow('i53-dialog-390', ['.ib-detail', '.ib-dispatch-box', '.ib-target-preview'])
  const submitBtn = dialog.getByRole('button', { name: '创建并启用自动领取', exact: true })
  const box = await submitBtn.boundingBox()
  assert.ok(box && box.y >= 0 && box.y + box.height <= 844, `Submit button should be reachable in 390x844 viewport, got ${JSON.stringify(box)}`)

  // 模拟一次响应丢失，验证原键幂等重试只创建 1 个任务且正确入队
  const convKeys = []
  await page.route('**/api/inbox/*/convert', async route => {
    convKeys.push(route.request().headers()['idempotency-key'])
    if (convKeys.length === 1) {
      assert.equal((await route.fetch()).status(), 200)
      await route.abort()
      return
    }
    await route.continue()
  })
  await submitBtn.click()
  await dialog.getByRole('button', { name: '用原键重试' }).waitFor()
  await dialog.getByRole('button', { name: '用原键重试' }).click()
  await page.unroute('**/api/inbox/*/convert')
  assert.ok(convKeys.length >= 2 && convKeys[0] === convKeys[1], 'Convert dispatch retry must reuse idempotency key')

  await dialog.locator('.ib-target-receipt').getByText(/已转为任务/).waitFor()
  await dialog.locator('.ib-target-dispatch').getByText(`I53Worker-${stamp}`).waitFor()
  await dialog.locator('.ib-target-dispatch').getByText('待领取', { exact: true }).waitFor()

  // 确认真实队列可领 → 领取 → Today「执行中」可见 → 提交 → Today「待我验收」可见
  const avail = await api('/agent/queue/available', {}, 'GET', { Authorization: 'Bearer ' + workerAgent.token })
  const dispatched = avail.items.find(t => t.title === capTitle)
  assert.ok(dispatched, 'Dispatched task must be in agent queue immediately')
  const claimed = await api('/agent/queue/claim', { taskId: dispatched.id, workerId: 'e2e-i53' }, 'POST', {
    Authorization: 'Bearer ' + workerAgent.token,
    'Idempotency-Key': `i53-claim-${stamp}`,
  })
  assert.equal(claimed.taskStatus, 'doing')

  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto(BASE + '/today')
  const doingQueueAfter = page.locator('.today-queue').filter({ has: page.getByRole('button', { name: '执行中', exact: true }) })
  await doingQueueAfter.locator('.today-entry', { hasText: capTitle }).waitFor()

  await api(`/agent/queue/attempts/${claimed.attemptId}/submit`, {
    leaseProof: claimed.leaseProof,
    fencingEpoch: claimed.fencingEpoch,
    version: claimed.version,
    taskVersion: claimed.taskVersion,
    summary: 'I53 E2E done',
  }, 'POST', {
    Authorization: 'Bearer ' + workerAgent.token,
    'Idempotency-Key': `i53-submit-${stamp}`,
  })
  await page.goto(BASE + '/today')
  const reviewQueueAfter = page.locator('.today-queue').filter({ has: page.getByRole('button', { name: '待我验收', exact: true }) })
  await reviewQueueAfter.locator('.today-entry', { hasText: capTitle }).waitFor()

  // 确认没有重复派单
  const allMatching = await api('/tasks?q=' + encodeURIComponent(capTitle))
  assert.equal(allMatching.total, 1)
  assert.ok(queuedTask.id > 0)

  assert.deepEqual(errors, [], 'Unexpected page errors: ' + errors.join('; '))
  console.log('PASS e2e-today-dispatch: Issue #50 status strip/doing/clamp/overflow & Issue #53 one-step convert dispatch/auto-claim/retry/queue')
} finally {
  await browser.close()
}
