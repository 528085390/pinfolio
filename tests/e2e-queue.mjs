import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { BASE } from './env.mjs'
import { CHROME } from '../tools/chrome-path.mjs'
import { login } from './login.mjs'

const browser = await chromium.launch({ executablePath: CHROME })
try {
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 860 }, reducedMotion: 'reduce' })
  page.setDefaultTimeout(10000)
  const errors = []
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()) })

  await login(page)

  // Create an Agent with queue scopes via API inside browser context (same-origin owner Cookie)
  const agent = await page.evaluate(async () => {
    const res = await fetch('/api/auth/agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'e2e-queue-worker',
        scopes: ['tasks:read', 'tasks:write', 'queue:claim', 'queue:report'],
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    })
    const body = await res.json().catch(() => ({}))
    if (res.status !== 201) throw new Error(`POST /api/auth/agents -> ${res.status}: ${JSON.stringify(body)}`)
    return body
  })

  // Verify Settings -> AgentCard exposes queue scopes unchecked by default
  await page.locator('.nav-item[data-page="settings"]').click()
  await page.locator('.ib-agents form').getByText('queue:claim', { exact: true }).waitFor()
  await page.locator('.ib-agents form').getByText('queue:report', { exact: true }).waitFor()
  const claimBox = page.locator('label', { hasText: 'queue:claim' }).locator('input[type="checkbox"]')
  assert.equal(await claimBox.isChecked(), false)

  // Go to Tasks page, create queue-enabled task assigned to Agent
  await page.locator('.nav-item[data-page="tasks"]').click()
  const title = 'QueueE2E-' + Date.now()
  await page.getByRole('button', { name: '新建任务', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('任务标题').fill(title)
  await dialog.getByLabel('负责人').selectOption(String(agent.id))
  await dialog.getByLabel('允许该 Agent 自动领取').check()
  await dialog.getByRole('button', { name: '创建任务', exact: true }).click()
  await dialog.locator('h3', { hasText: title }).waitFor()
  await dialog.getByText('执行队列与租约').waitFor()
  await dialog.getByText('待领取').waitFor()

  // Find task id and simulate external worker claim + heartbeat
  const listRes = await fetch(BASE + '/api/agent/queue/available', {
    headers: { Authorization: 'Bearer ' + agent.token },
  })
  const avail = await listRes.json()
  const targetTask = avail.items.find(x => x.title === title)
  assert.ok(targetTask, 'created task must be available in queue')

  const claimRes = await fetch(BASE + '/api/agent/queue/claim', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + agent.token, 'Idempotency-Key': 'e2e-claim-1' },
    body: JSON.stringify({ taskId: targetTask.id, workerId: 'e2e-runner-alpha', operationId: 'op-e2e-1' }),
  })
  assert.equal(claimRes.status, 200)
  const claimed = await claimRes.json()

  const hbRes = await fetch(BASE + `/api/agent/queue/attempts/${claimed.attemptId}/heartbeat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + agent.token, 'Idempotency-Key': 'e2e-hb-1' },
    body: JSON.stringify({
      fencingEpoch: claimed.fencingEpoch, leaseProof: claimed.leaseProof, version: claimed.version,
      progress: 'running E2E verification step', checkpointRef: 'ckpt:e2e-1', externalRunId: 'run-e2e-9',
    }),
  })
  assert.equal(hbRes.status, 200)

  // Reopen task detail to verify desktop display of active lease + external-stop disclaimer
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  await page.locator('.ib-row', { hasText: title }).click()
  await dialog.getByText('running E2E verification step').waitFor()
  await dialog.getByText('ckpt:e2e-1').waitFor()
  await dialog.getByText('run-e2e-9').waitFor()
  await dialog.getByText(/无法保证停止已在外部开始的操作/).waitFor()

  // Narrow viewport (~390px) overflow check
  await page.setViewportSize({ width: 390, height: 844 })
  for (const el of [dialog, page.locator('.tasks-page')]) {
    assert.ok(await el.evaluate(n => n.scrollWidth <= n.clientWidth), 'no horizontal overflow at 390px')
  }

  // Owner releases lease via UI and verifies state returns to queued with append-only history
  await dialog.getByPlaceholder('操作理由（可选）').fill('e2e release')
  await dialog.getByRole('button', { name: '收回租约', exact: true }).click()
  await dialog.getByText('待领取').waitFor()
  await dialog.getByText(/#1 · 已取消\/收回 · e2e-runner-alpha/).waitFor()

  assert.deepEqual(errors, [], 'unexpected console errors: ' + errors.join('; '))
  console.log('PASS e2e-queue desktop (1280px) and mobile (390px)')
} finally {
  await browser.close()
}
