// 独立空库浏览器回归 #44、#59。构建后 E2E_ONLY=e2e-events node tests/run.mjs --only=ci
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import 'tsx/esm'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { CHROME } from '../tools/chrome-path.mjs'
import { isolatedEnv } from './isolation.mjs'

const TEST_PASSWORD = 'e2e-events-password'
const dataDir = mkdtempSync(join(tmpdir(), 'pinfolio-e2e-events-'))
Object.assign(process.env, isolatedEnv({ dataDir, port: 0, password: TEST_PASSWORD }))
process.env.MONITOR_SNAPSHOT = join(dataDir, 'monitor-snapshot.md')

const { db } = await import('../server/db.js')
const { container, startServer } = await import('../server/app.js')
const handle = await startServer({ port: 0, hostname: '127.0.0.1' })
const BASE = handle.url
process.env.E2E_BASE = BASE
process.env.PINBOARD_PASSWORD = TEST_PASSWORD
const { login } = await import('./login.mjs')
const browser = await chromium.launch({ executablePath: CHROME })

try {
  const page = await browser.newPage({
    locale: 'zh-CN',
    reducedMotion: 'reduce',
    viewport: { width: 1280, height: 860 },
  })
  page.setDefaultTimeout(12_000)
  const errors = []
  const consoleErrors = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()) })

  await login(page, BASE, { pin: false, password: TEST_PASSWORD })

  const ownerApi = async (path, data, method = data ? 'POST' : 'GET') => {
    const res = await page.request.fetch(BASE + '/api/' + path, { method, data })
    assert.ok(res.ok(), `${method} ${path} -> ${res.status()} ${await res.text()}`)
    return res.json()
  }

  // Create restricted Agent with queue + event read/ack + monitor read scopes
  const agent = await ownerApi('auth/agents', {
    name: 'e2e-events-agent',
    scopes: ['tasks:read', 'tasks:write', 'queue:claim', 'queue:report', 'events:read', 'events:ack', 'monitors:read', 'notes:read', 'notes:write'],
    taskIds: '*',
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  })
  const agentApi = async (path, data, method = data ? 'POST' : 'GET') => {
    const res = await fetch(BASE + '/api/agent/' + path, {
      method,
      headers: {
        Authorization: 'Bearer ' + agent.token,
        'Idempotency-Key': crypto.randomUUID(),
        ...(data ? { 'Content-Type': 'application/json' } : {}),
      },
      body: data ? JSON.stringify(data) : undefined,
    })
    const body = await res.json().catch(() => ({}))
    assert.ok(res.ok, `AGENT ${method} ${path} -> ${res.status} ${JSON.stringify(body)}`)
    return body
  }

  const stamp = Date.now()

  // 1) No-due-date queue task: claim -> heartbeat -> submit (produces task.queue.claimed + task.queue.submitted, both info)
  const normalTitle = `NoDue-${stamp}`
  const normalTask = await ownerApi('tasks', {
    title: normalTitle,
    assigneeKind: 'agent',
    assigneeId: String(agent.id),
    queueEnabled: true,
    queueLeaseTtlS: 300,
  })
  const claimed = await agentApi('queue/claim', { taskId: normalTask.id, workerId: 'w-events-1' })
  const hb = await agentApi(`queue/attempts/${claimed.attemptId}/heartbeat`, {
    fencingEpoch: claimed.fencingEpoch,
    leaseProof: claimed.leaseProof,
    version: claimed.version,
    progress: 'working',
  })
  await agentApi(`queue/attempts/${claimed.attemptId}/submit`, {
    fencingEpoch: claimed.fencingEpoch,
    leaseProof: claimed.leaseProof,
    version: hb.version,
    taskVersion: hb.taskVersion,
    summary: 'done normally',
  })

  // 2) Second no-due-date queue task: claim -> fail (produces task.queue.failed, warning)
  const failedTask = await ownerApi('tasks', {
    title: `FailTask-${stamp}`,
    assigneeKind: 'agent',
    assigneeId: String(agent.id),
    queueEnabled: true,
    queueLeaseTtlS: 300,
  })
  const claimed2 = await agentApi('queue/claim', { taskId: failedTask.id, workerId: 'w-events-2' })
  await agentApi(`queue/attempts/${claimed2.attemptId}/fail`, {
    fencingEpoch: claimed2.fencingEpoch,
    leaseProof: claimed2.leaseProof,
    version: claimed2.version,
    failureCode: 'worker_timeout',
    retryClass: 'none',
    reason: 'synthetic timeout',
  })

  // 3) Truly overdue task (high priority -> critical)
  const overdueTitle = `RealOverdue-${stamp}`
  await ownerApi('tasks', {
    title: overdueTitle,
    dueDate: '2020-01-01',
    priority: 'high',
  })
  const scanRes = await container.identity.events.scanOverdueTasks()
  assert.equal(scanRes.created, 1, 'expected exactly 1 task.overdue event')

  // 4) Real Push monitor fault (critical)
  const monName = `MonFault-${stamp}`
  const mon = await ownerApi('monitors', { type: 'push', name: monName })
  await ownerApi('push/' + mon.pushToken, { status: 'down' })

  // Verify Agent event_pull still sees original persisted raw event types
  const sub = await agentApi('subscriptions', { name: 'e2e-pull', startMode: 'earliest' })
  const pulled = await agentApi(`subscriptions/${sub.id}/events?limit=20`, undefined, 'GET')
  const pulledTypes = new Set(pulled.items.map(i => i.type))
  assert.ok(pulledTypes.has('task.queue.claimed'))
  assert.ok(pulledTypes.has('task.queue.submitted'))
  assert.ok(pulledTypes.has('task.queue.failed'))
  assert.ok(pulledTypes.has('task.overdue'))
  assert.ok(pulledTypes.has('monitor.incident.opened'))

  const fits = async selector => {
    const el = page.locator(selector)
    await el.waitFor()
    const ok = await el.evaluate(n =>
      n.scrollWidth <= n.clientWidth + 1 &&
      n.getBoundingClientRect().right <= window.innerWidth + 1 &&
      document.documentElement.scrollWidth <= window.innerWidth + 1,
    )
    assert.ok(ok, `horizontal overflow detected on ${selector}`)
  }

  // Navigate to Events Center (zh, 1280x860)
  await page.goto(BASE + '/events')
  await page.locator('.ev-sources').waitFor()
  await page.locator('.ev-row').first().waitFor()

  // Check source pill & source dropdown & type optgroup in zh
  const pillsText = await page.locator('.ev-sources').innerText()
  assert.ok(pillsText.includes('任务事件 · 已启用'), `expected 任务事件 pill, got: ${pillsText}`)
  assert.ok(!pillsText.includes('任务逾期'), `source pill must not say 任务逾期: ${pillsText}`)

  const srcSelect = page.getByLabel('来源', { exact: true })
  assert.equal(await srcSelect.locator('option[value="task"]').textContent(), '任务事件')

  const typeSelect = page.getByLabel('类型', { exact: true })
  assert.equal(await typeSelect.locator('optgroup[label="任务事件"] option').count(), 5)

  // Verify default list rows have distinct source/type/severity labels and localized summaries
  const allRowsText = await page.locator('.ib-list').innerText()
  assert.ok(allRowsText.includes(`任务 #${normalTask.id} 已领取（第 1 次尝试，代次 1）`))
  assert.ok(allRowsText.includes(`任务 #${normalTask.id} 已通过队列交付（第 1 次尝试）`))
  assert.ok(allRowsText.includes(`任务 #${failedTask.id} 队列执行失败（第 1 次尝试，worker_timeout）`))
  assert.ok(allRowsText.includes(`任务逾期 · ${overdueTitle}`))
  assert.ok(allRowsText.includes(`观测故障发生 · ${monName} (不可用)`))

  // Inspect claimed event row badges
  const claimedRow = page.locator('.ev-row', { hasText: `任务 #${normalTask.id} 已领取` })
  assert.equal(await claimedRow.locator('.ev-badge.ev-sev-info').innerText(), '信息')
  assert.equal(await claimedRow.locator('.ib-source').innerText(), '任务事件')
  assert.equal(await claimedRow.locator('.ev-type').innerText(), '任务已领取')

  // Inspect detail view + raw audit fields + owner ack preserves raw type/summary
  await claimedRow.click()
  const detailCol = page.locator('.ev-detail-col')
  await detailCol.locator('h3', { hasText: `任务 #${normalTask.id} 已领取（第 1 次尝试，代次 1）` }).waitFor()
  await detailCol.locator('summary').click()
  const auditCode = await detailCol.locator('details code').innerText()
  assert.equal(auditCode, `task.queue.claimed · Task #${normalTask.id} claimed (attempt #1, epoch 1)`)
  await detailCol.getByRole('button', { name: '确认事件', exact: true }).click()
  await detailCol.locator('.ev-section .ib-source', { hasText: '已确认' }).waitFor()
  assert.equal(await detailCol.locator('details code').innerText(), auditCode)

  // Filter combinations in zh
  const sevSelect = page.getByLabel('严重级', { exact: true })

  await typeSelect.selectOption('task.overdue')
  await page.waitForFunction(t => document.querySelectorAll('.ev-row').length === 1 && document.querySelector('.ev-row')?.textContent?.includes(t), overdueTitle)

  await srcSelect.selectOption('task')
  await typeSelect.selectOption('task.queue.claimed')
  await page.waitForFunction(id => document.querySelectorAll('.ev-row').length === 2 && document.querySelector('.ib-list')?.textContent?.includes(`任务 #${id} 已领取`), normalTask.id)

  await typeSelect.selectOption('task.queue.submitted')
  await page.waitForFunction(id => document.querySelectorAll('.ev-row').length === 1 && document.querySelector('.ev-row')?.textContent?.includes(`任务 #${id} 已通过队列交付`), normalTask.id)

  await typeSelect.selectOption('')
  await sevSelect.selectOption('info')
  await page.waitForFunction(() => document.querySelectorAll('.ev-row').length === 3)
  const infoText = await page.locator('.ib-list').innerText()
  assert.ok(infoText.includes('任务已领取') && infoText.includes('任务队列已交付'))
  assert.ok(!infoText.includes('任务逾期') && !infoText.includes(overdueTitle))

  await sevSelect.selectOption('warning')
  await page.waitForFunction(() => document.querySelectorAll('.ev-row').length === 1)
  assert.ok((await page.locator('.ev-row').innerText()).includes('任务队列执行失败'))

  await srcSelect.selectOption('monitor')
  await sevSelect.selectOption('critical')
  await page.waitForFunction(name => document.querySelectorAll('.ev-row').length === 1 && document.querySelector('.ev-row')?.textContent?.includes(name), monName)

  await srcSelect.selectOption('task')
  await typeSelect.selectOption('monitor.incident.opened')
  await sevSelect.selectOption('')
  await page.getByText('暂无符合条件的事件').waitFor()

  // Reset filters & check 390x844 zh layout
  await page.setViewportSize({ width: 390, height: 844 })
  await srcSelect.selectOption('')
  await typeSelect.selectOption('')
  await page.waitForFunction(() => document.querySelectorAll('.ev-row').length === 6)
  await fits('.events-page')

  // Switch to English at 390x844 and re-verify source pill, dropdown, optgroup, localized summary, and filtering
  await page.evaluate(() => localStorage.setItem('pinboard-locale', 'en'))
  await page.reload()
  await page.locator('.ev-sources').waitFor()
  await page.locator('.ev-row').first().waitFor()

  const enPills = await page.locator('.ev-sources').innerText()
  assert.ok(enPills.includes('Task events · Enabled'), `expected Task events pill, got: ${enPills}`)
  assert.ok(!enPills.includes('Task overdue'))

  const enSrc = page.getByLabel('Source', { exact: true })
  const enType = page.getByLabel('Type', { exact: true })
  const enSev = page.getByLabel('Severity', { exact: true })
  assert.equal(await enSrc.locator('option[value="task"]').textContent(), 'Task events')
  assert.equal(await enType.locator('optgroup[label="Task events"] option').count(), 5)

  const enClaimedRow = page.locator('.ev-row', { hasText: `Task #${normalTask.id} claimed` })
  assert.equal(await enClaimedRow.locator('.ev-badge.ev-sev-info').innerText(), 'Info')
  assert.equal(await enClaimedRow.locator('.ib-source').innerText(), 'Task events')
  assert.equal(await enClaimedRow.locator('.ev-type').innerText(), 'Task claimed')
  assert.ok((await enClaimedRow.innerText()).includes(`Task #${normalTask.id} claimed (attempt #1, epoch 1)`))

  await enType.selectOption('task.overdue')
  await page.waitForFunction(t => document.querySelectorAll('.ev-row').length === 1 && document.querySelector('.ev-row')?.textContent?.includes(t), overdueTitle)
  assert.equal(await page.locator('.ev-row .ib-source').innerText(), 'Task events')
  assert.equal(await page.locator('.ev-row .ev-type').innerText(), 'Task overdue')

  await enSrc.selectOption('task')
  await enType.selectOption('')
  await enSev.selectOption('info')
  await page.waitForFunction(() => document.querySelectorAll('.ev-row').length === 3)
  const enInfoText = await page.locator('.ib-list').innerText()
  assert.ok(!enInfoText.includes('Task overdue') && !enInfoText.includes(overdueTitle))
  await fits('.events-page')

  // #59 两个真实租约过期，只让其中一个任务重试、提交成果并通过验收。
  const expire = async title => {
    const task = await ownerApi('tasks', {
      title, assigneeKind: 'agent', assigneeId: agent.id, queueEnabled: true, queueMaxAttempts: 2,
    })
    const claim = await agentApi('queue/claim', { taskId: task.id, workerId: 'sample-worker' })
    db.prepare('UPDATE queue_attempts SET lease_until=? WHERE id=?').run(new Date(Date.now() - 60000).toISOString(), claim.attemptId)
    assert.equal((await container.identity.queue.expireDue()).expired, 1)
    return task
  }
  const open = await expire('Sample B · Pending retry')
  const done = await expire('Sample A · Delivery verified')
  const { taskVersion } = await ownerApi(`tasks/${done.id}/attempts`)
  await ownerApi(`tasks/${done.id}/attempts/retry`, { version: taskVersion, reason: 'Verified safe to retry' })
  const retry = await agentApi('queue/claim', { taskId: done.id, workerId: 'sample-worker' })
  const note = await agentApi('notes', { content: 'Sample A · Verification complete' })
  const submitted = await agentApi(`queue/attempts/${retry.attemptId}/submit`, {
    version: retry.version, leaseProof: retry.leaseProof, fencingEpoch: retry.fencingEpoch,
    taskVersion: retry.taskVersion, summary: 'Sample checks passed', resultNoteId: note.id,
  })
  const [recovered, pending] = (await ownerApi('events?type=task.queue.expired')).items
  assert.equal(pending.payload.taskId, open.id)
  assert.equal(recovered.payload.taskId, done.id)
  // 在另一端验收，验证刷新同步更新选中详情和列表。
  await page.goto(BASE + '/events?case=review')
  const selected = page.locator('.ev-row', { hasText: '#' + recovered.id + ' ·' })
  await selected.click()
  await detailCol.locator('.ev-later button').last().waitFor()
  assert.equal(await detailCol.locator('.ev-recovered').count(), 0)
  await ownerApi(`tasks/${done.id}/approve`, { version: submitted.taskVersion })
  await page.locator('.ev-filters').getByRole('button', { name: 'Refresh', exact: true }).click()
  await selected.locator('.ev-recovered').waitFor()
  await detailCol.locator('.ev-recovered').waitFor()
  const snapshot = () => [
    'SELECT * FROM event_handlings ORDER BY event_id',
    'SELECT * FROM domain_events ORDER BY id',
    'SELECT id,version,status FROM tasks ORDER BY id',
    'SELECT * FROM task_activities ORDER BY id',
    'SELECT * FROM event_task_links ORDER BY id',
  ].map(query => db.prepare(query).all())
  const before = snapshot()
  const shots = process.env.ISSUE59_SCREENSHOTS
  if (shots) mkdirSync(shots, { recursive: true })
  for (const lang of ['zh', 'en']) {
    const en = lang === 'en'
    const label = en ? 'Recovered' : '历史已恢复'
    const waiting = en ? 'Recovery pending' : '仍待恢复'
    const recovery = page.getByLabel(en ? 'Task recovery' : '任务恢复状态', { exact: true })
    const rows = page.locator('.ev-row')
    const heading = id => detailCol.getByText((en ? 'Event detail #' : '事件详情 #') + id, { exact: true })
    const button = name => detailCol.getByRole('button', { name, exact: true })
    await page.evaluate(lang => localStorage.setItem('pinboard-locale', lang), lang)
    for (const [size, width, height] of [['desktop', 1280, 860], ['mobile', 390, 844]]) {
      const shot = async (state, locator) => {
        if (!shots) return
        if (locator) await locator.evaluate(el => el.scrollIntoView({ block: 'start', behavior: 'instant' }))
        await page.screenshot({ path: join(shots, `issue59-${lang}-${size}-${state}.png`), animations: 'disabled' })
      }
      await page.setViewportSize({ width, height })
      await page.goto(BASE + '/events?case=' + lang + '-' + size)
      await page.getByLabel(en ? 'Type' : '类型', { exact: true }).selectOption('task.queue.expired')
      await page.waitForFunction(() => document.querySelectorAll('.ev-row').length === 2)
      for (const [i, status] of [label, waiting].entries()) {
        assert.equal(await rows.nth(i).locator('.ev-current b').innerText(), status)
        assert.equal(await rows.nth(i).locator('.ev-sev-warning').innerText(), en ? 'Warning' : '警告')
        assert.ok((await rows.nth(i).innerText()).includes(en ? 'Handling · New' : '人工处置 · 未处理'))
      }
      await fits('.events-page')
      await shot('list', recovery)
      await recovery.selectOption('pending')
      await page.waitForFunction(() => document.querySelectorAll('.ev-row').length === 1)
      await rows.click()
      await heading(pending.id).waitFor()
      await detailCol.getByText(waiting, { exact: true }).waitFor()
      await fits('.ev-card')
      await recovery.selectOption('recovered_unconfirmed')
      await rows.filter({ hasText: label }).click()
      await heading(recovered.id).waitFor()
      await detailCol.getByText(label, { exact: true }).waitFor()
      assert.equal(await rows.count(), 1)
      assert.equal(await detailCol.locator('.ev-later button').count(), 2)
      await shot('filter', recovery)
      await shot('detail', detailCol)
      await fits('.ev-card')
      await button((en ? 'View source task #' : '查看原任务 #') + done.id).click()
      const dialog = page.getByRole('dialog')
      await dialog.locator('h3', { hasText: done.title }).waitFor()
      await dialog.locator('.ib-meta .ib-source', { hasText: en ? 'Done' : '已完成' }).waitFor()
      await shot('source')
      await page.goBack()
      await heading(recovered.id).waitFor()
      await detailCol.getByText(label, { exact: true }).waitFor()
      assert.equal(await recovery.inputValue(), 'recovered_unconfirmed')
      await page.reload()
      await heading(recovered.id).waitFor()
      await detailCol.getByText(label, { exact: true }).waitFor()
      const convert = button(en ? 'Convert to task' : '转为待办')
      await convert.click()
      await detailCol.locator('.ev-notice', { hasText: en ? 'source task is done' : '原任务已完成' }).waitFor()
      await button(en ? 'Create task' : '确认创建待办').waitFor()
      await fits('.ev-card')
      await convert.click()
      await detailCol.locator('.ev-later button').last().click()
      await detailCol.locator('h3', { hasText: en ? 'submitted via queue' : '已通过队列交付' }).waitFor()
      assert.deepEqual(snapshot(), before)
    }
  }
  // 只有显式提交才发生转换；再次提交复用同一个待办。
  await page.locator('.ev-row').click()
  const convert = detailCol.getByRole('button', { name: 'Convert to task' })
  await convert.click()
  await detailCol.getByRole('button', { name: 'Create task' }).click()
  await detailCol.locator('.ev-linked-list button').waitFor()
  await convert.click()
  await detailCol.getByText(/Task already linked/).waitFor()
  await detailCol.getByRole('button', { name: 'Reuse task' }).click()
  await detailCol.locator('.ev-convert-form').waitFor({ state: 'hidden' })
  assert.equal((await ownerApi('events/' + recovered.id)).linkedTasks.length, 1)
  assert.deepEqual((await ownerApi('events/' + recovered.id)).handling, recovered.handling)
  assert.deepEqual(errors, [], 'pageerrors: ' + errors.join('; '))
  assert.deepEqual(consoleErrors, [], 'console errors: ' + consoleErrors.join('; '))
  console.log('PASS e2e-events zh/en, 1280×860 & 390×844, recovery filters, navigation, audit and conversion')
} finally {
  await browser.close()
  await handle.close()
  db.close()
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
}
