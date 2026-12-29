import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { CHROME } from '../tools/chrome-path.mjs'
import { BASE } from './env.mjs'
import { login } from './login.mjs'

// 统一经 tests/run.mjs 调度，仅运行在声明 isolated/testMode 的隔离实例。
const health = await (await fetch(BASE + '/api/health')).json()
assert.ok(health.isolated === true || health.testMode === true, 'e2e-automation requires an isolated/testMode instance')

const browser = await chromium.launch({ executablePath: CHROME })
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(15000)
  const consoleErrors = []
  const failedRequests = []
  page.on('pageerror', err => consoleErrors.push(err.message))
  page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()) })
  page.on('response', res => {
    if (res.status() >= 400 && !res.url().includes('/api/auth/state')) {
      failedRequests.push(`${res.status()} ${res.url()}`)
    }
  })

  await login(page, BASE, { pin: true })

  // 确认跨站 Origin 被 sameOrigin 拒绝（403）
  const crossRes = await page.request.post(BASE + '/api/automation-rules', {
    headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
    data: { name: 'x', triggerSpec: { type: 'monitor.incident.opened' }, conditionSpec: {}, actionSpecs: [{ id: 'suggest', status: 'acknowledged' }] },
  })
  assert.equal(crossRes.status(), 403, 'Cross-origin POST to automation-rules must be rejected with 403')

  // 进入设置 -> 自动化规则（桌面 1280x800）
  await page.locator('.nav-item[data-page="settings"]').click()
  await page.locator('#sec-automation').scrollIntoViewIfNeeded()
  const card = page.locator('.auto-card')
  await card.getByText('自动化规则', { exact: true }).waitFor()

  const beforeTasks = (await (await page.request.get(BASE + '/api/tasks?limit=1')).json()).total
  const ruleName = 'E2E Auto ' + Date.now()

  // 用「当……发生 / 且……满足 / 就……」编辑器创建默认禁用草稿
  await card.getByRole('button', { name: '新建规则', exact: true }).click()
  await card.getByLabel('规则名称').fill(ruleName)
  await card.locator('.auto-editor input[type="checkbox"]').nth(1).check()
  await card.getByRole('button', { name: '保存', exact: true }).click()
  await card.getByText('规则草稿已创建（默认禁用）').waitFor()
  const item = card.locator('.auto-item', { hasText: ruleName })
  await item.getByText('已暂停').waitFor()

  // 只读试运行（合成样本）：不写入任何任务
  await item.getByRole('button', { name: '试运行', exact: true }).click()
  await card.getByRole('button', { name: '用安全合成样本试运行', exact: true }).click()
  await card.locator('.auto-preview-out').getByText('event:0:create_task:owner').waitFor()
  await card.getByRole('button', { name: '关闭', exact: true }).click()
  const afterPreviewTasks = (await (await page.request.get(BASE + '/api/tasks?limit=1')).json()).total
  assert.equal(afterPreviewTasks, beforeTasks, 'Read-only preview must not create any task')

  // 自备一条 Push 故障事件，确保回放预览 UI 在隔离空库中也实际验证原因/动作/去重键
  let opts = await (await page.request.get(BASE + '/api/automation-rules/options')).json()
  if (!opts.events.length) {
    const monRes = await page.request.post(BASE + '/api/monitors', {
      headers: { 'content-type': 'application/json' },
      data: { type: 'push', name: 'auto-e2e-' + Date.now(), interval: 60 },
    })
    assert.equal(monRes.status(), 201)
    const { pushToken } = await monRes.json()
    const pushRes = await page.request.post(`${BASE}/api/push/${pushToken}`, {
      headers: { 'content-type': 'application/json' },
      data: { status: 0, msg: 'e2e synthetic down' },
    })
    assert.equal(pushRes.status(), 200)
    opts = await (await page.request.get(BASE + '/api/automation-rules/options')).json()
  }
  assert.ok(opts.events.length > 0, 'Expected at least one event for replay preview check')
  const evId = opts.events[0].id
  await item.getByRole('button', { name: '历史回放', exact: true }).click()
  await card.locator('.auto-panel input.input').fill(String(evId))
  await card.getByRole('button', { name: '预览回放', exact: true }).click()
  await card.locator('.auto-panel .auto-run-item').first().waitFor()
  await card.locator('.auto-panel .auto-run-item').first().getByText(`event:${evId}:create_task:owner`).waitFor()
  await card.getByRole('button', { name: '关闭', exact: true }).click()

  // 启用 -> 暂停切换
  await item.getByRole('button', { name: '启用', exact: true }).click()
  await card.getByText('规则已启用（仅处理之后的新事件）').waitFor()
  await item.getByRole('button', { name: '暂停', exact: true }).click()
  await card.getByText('规则已暂停（不再创建新运行）').waitFor()

  // 窄屏 390x844 无横向溢出（浅色与深色）
  await page.setViewportSize({ width: 390, height: 844 })
  for (const theme of ['light', 'dark']) {
    await page.evaluate(v => { document.documentElement.dataset.theme = v }, theme)
    const overflow = await card.evaluate(el => el.scrollWidth - el.clientWidth)
    assert.ok(overflow <= 1, `Narrow 390px overflow in ${theme}: ${overflow}px`)
  }

  // 英文界面 smoke（直接点击页面语言切换，避免 login() 的 initScript 在 reload 时重钉中文）
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.locator('button.chip', { hasText: 'English' }).first().click()
  await page.locator('.auto-card').getByText('Automation rules', { exact: true }).waitFor()
  await page.locator('.auto-item', { hasText: ruleName }).waitFor()

  assert.deepEqual(consoleErrors, [], 'Unexpected console/page errors: ' + consoleErrors.join(' | '))
  assert.deepEqual(failedRequests, [], 'Unexpected 4xx/5xx responses: ' + failedRequests.join(' | '))
} finally {
  await browser.close()
}
