import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { BASE } from './env.mjs'
import { CHROME } from '../tools/chrome-path.mjs'
import { login } from './login.mjs'

const browser = await chromium.launch({ executablePath: CHROME })
try {
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 860 }, reducedMotion: 'reduce' })
  const page = await context.newPage()
  page.setDefaultTimeout(12000)
  const errors = []
  page.on('pageerror', e => errors.push('pageerror: ' + e.message))
  page.on('console', msg => {
    if (msg.type() !== 'error') return
    const txt = msg.text()
    if (/ERR_INTERNET_DISCONNECTED|Failed to load resource/.test(txt)) return
    errors.push(txt)
  })

  await login(page, BASE, { pin: false })

  const ownerApi = async (path, data, method = data ? 'POST' : 'GET') => {
    const res = await page.request.fetch(BASE + '/api/' + path, { method, data })
    assert.ok(res.ok(), `${method} ${path} -> ${res.status()}`)
    return res.json()
  }

  const agentApi = async (token, path, data, method = data ? 'POST' : 'GET', key) => {
    const res = await fetch(BASE + '/api/' + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + token,
        ...(key ? { 'Idempotency-Key': key } : {}),
      },
      ...(data ? { body: JSON.stringify(data) } : {}),
    })
    const body = await res.json().catch(() => ({}))
    assert.ok(res.ok, `agent ${method} ${path} -> ${res.status}: ${JSON.stringify(body)}`)
    return body
  }

  const fits = async (dialog) => {
    for (const el of [dialog, page.locator('.tasks-page')]) {
      assert.ok(await el.evaluate(n => n.scrollWidth <= n.clientWidth + 1), 'no horizontal overflow')
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
  }

  const agent = await ownerApi('auth/agents', {
    name: 'e2e-kettu-trace-' + Date.now(),
    scopes: ['tasks:read', 'tasks:write', 'queue:claim', 'queue:report'],
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  })

  const title = 'ExtWorkE2E-' + Date.now()
  const task = await ownerApi('tasks', {
    title,
    description: 'Trace synthetic Kettu execution',
    assigneeKind: 'agent',
    assigneeId: String(agent.id),
    queueEnabled: true,
    queuePolicy: 'manual_only',
    queueLeaseTtlS: 300,
    queueMaxAttempts: 1,
  })
  const opId = 'kd-' + task.id + '-e2e49'
  const claimed = await agentApi(agent.token, 'agent/queue/claim', {
    taskId: task.id, workerId: 'kettu-e2e-worker', operationId: opId,
  }, 'POST', 'ext-claim-' + task.id)

  // First observation: accepted with null sessionId
  const hb1 = await agentApi(agent.token, `agent/queue/attempts/${claimed.attemptId}/heartbeat`, {
    fencingEpoch: claimed.fencingEpoch,
    leaseProof: claimed.leaseProof,
    version: claimed.version,
    progress: 'Kettu accepted',
    checkpointRef: opId,
    externalRunId: 'req-e2e-49',
    kettu: {
      status: 'accepted',
      sessionId: null,
      botId: 'bot-e2e',
      botName: 'E2E Bot',
      handle: '@e2ebot',
      host: 'local',
      hostLabel: 'lab-host',
      project: 'Pinfolio',
    },
  }, 'POST', 'ext-hb1-' + task.id)

  await page.goto(BASE + '/tasks')
  await page.locator('.ib-row', { hasText: title }).click()
  const dialog = page.getByRole('dialog')
  const work = dialog.locator('.task-work')
  await work.waitFor()
  await work.getByText('外部 Agent 执行 · UTC').waitFor()
  await work.getByText(/E2E Bot.*@e2ebot.*bot-e2e/).waitFor()
  await work.getByText(/local · lab-host/).waitFor()
  await work.getByText(/Pinfolio/).waitFor()
  await work.getByRole('link', { name: 'req-e2e-49' }).waitFor()
  assert.equal(await work.locator('a[href="kettu://request/req-e2e-49"]').count(), 1)
  assert.equal(await work.locator('a[href^="kettu://session/"]').count(), 0)
  await work.getByText('会话未建立或未返回有效编号').waitFor()
  await work.getByText(/主机在线状态不可用/).waitFor()
  const domText1 = await dialog.innerText()
  assert.ok(!domText1.includes('@kettu/1'))
  assert.ok(!domText1.includes(claimed.leaseProof))
  assert.ok(!domText1.includes(agent.token))
  await fits(dialog)

  // Second observation: waiting_user with verified sessionId
  await agentApi(agent.token, `agent/queue/attempts/${claimed.attemptId}/heartbeat`, {
    fencingEpoch: claimed.fencingEpoch,
    leaseProof: claimed.leaseProof,
    version: hb1.version,
    progress: 'Kettu waiting_user',
    checkpointRef: opId,
    externalRunId: 'req-e2e-49',
    kettu: {
      status: 'waiting_user',
      sessionId: 'sess-e2e-49',
      botId: 'bot-e2e',
      botName: 'E2E Bot',
      handle: '@e2ebot',
      host: 'local',
      hostLabel: 'lab-host',
      project: 'Pinfolio',
    },
  }, 'POST', 'ext-hb2-' + task.id)

  await dialog.locator('.task-panel-header').getByRole('button', { name: '刷新', exact: true }).click()
  await work.getByText('等待授权，请到 Kettu 核对请求。').waitFor()
  assert.equal(await work.locator('a[href="kettu://session/sess-e2e-49"]').count(), 1)
  await work.getByText('已接单', { exact: true }).waitFor()
  await work.getByText('等待授权', { exact: true }).waitFor()

  // Narrow viewport + English locale check
  await page.setViewportSize({ width: 390, height: 844 })
  await fits(dialog)
  await page.evaluate(() => localStorage.setItem('pinboard-locale', 'en'))
  await page.goto(BASE + '/tasks')
  await page.locator('.ib-row', { hasText: title }).click()
  const enWork = page.getByRole('dialog').locator('.task-work')
  await enWork.getByText('External Agent execution · UTC').waitFor()
  await enWork.getByText('Approval needed. Check the request in Kettu.').waitFor()
  await enWork.getByText(/Host presence unavailable/).waitFor()
  await fits(page.getByRole('dialog'))

  // Invalid legacy run ID must NOT generate a kettu:// link
  const badTitle = 'ExtWorkBadId-' + Date.now()
  const badTask = await ownerApi('tasks', {
    title: badTitle,
    description: 'Invalid run ID check',
    assigneeKind: 'agent',
    assigneeId: String(agent.id),
    queueEnabled: true,
    queuePolicy: 'manual_only',
    queueLeaseTtlS: 300,
    queueMaxAttempts: 1,
  })
  const badOp = 'kd-' + badTask.id + '-bad'
  const badClaim = await agentApi(agent.token, 'agent/queue/claim', {
    taskId: badTask.id, workerId: 'kettu-e2e-worker', operationId: badOp,
  }, 'POST', 'ext-bad-claim-' + badTask.id)
  await agentApi(agent.token, `agent/queue/attempts/${badClaim.attemptId}/heartbeat`, {
    fencingEpoch: badClaim.fencingEpoch,
    leaseProof: badClaim.leaseProof,
    version: badClaim.version,
    progress: 'Kettu running',
    checkpointRef: badOp,
    externalRunId: '../bad id',
  }, 'POST', 'ext-bad-hb-' + badTask.id)
  await page.goto(BASE + '/tasks')
  await page.locator('.ib-row', { hasText: badTitle }).click()
  const badWork = page.getByRole('dialog').locator('.task-work')
  await badWork.getByText('Request ID unavailable').waitFor()
  assert.equal(await badWork.locator('a[href^="kettu://"]').count(), 0)

  // Issue #52: delivery-blocked rendering in Task detail + CollabPage (zh/en, 1280/390, no leaks)
  await page.evaluate(() => localStorage.setItem('pinboard-locale', 'zh'))
  await page.setViewportSize({ width: 1280, height: 860 })
  const blockedTitle = 'ExtWorkBlocked-' + Date.now()
  const blockedTask = await ownerApi('tasks', {
    title: blockedTitle,
    description: 'Delivery blocked check',
    assigneeKind: 'agent',
    assigneeId: String(agent.id),
    queueEnabled: true,
    queuePolicy: 'manual_only',
    queueLeaseTtlS: 300,
    queueMaxAttempts: 1,
  })
  const blkOp = 'kd-' + blockedTask.id + '-blk52'
  const blkClaim = await agentApi(agent.token, 'agent/queue/claim', {
    taskId: blockedTask.id, workerId: 'kettu-e2e-worker', operationId: blkOp,
  }, 'POST', 'ext-blk-claim-' + blockedTask.id)
  const blkHb1 = await agentApi(agent.token, `agent/queue/attempts/${blkClaim.attemptId}/heartbeat`, {
    fencingEpoch: blkClaim.fencingEpoch,
    leaseProof: blkClaim.leaseProof,
    version: blkClaim.version,
    progress: 'Kettu accepted',
    checkpointRef: blkOp,
    externalRunId: 'req-e2e-52',
    kettu: {
      status: 'accepted', sessionId: 'sess-e2e-52', botId: 'bot-e2e', botName: 'E2E Bot',
      handle: '@e2ebot', host: 'local', hostLabel: 'lab-host', project: 'Pinfolio',
    },
  }, 'POST', 'ext-blk-hb1-' + blockedTask.id)
  await agentApi(agent.token, `agent/queue/attempts/${blkClaim.attemptId}/heartbeat`, {
    fencingEpoch: blkClaim.fencingEpoch,
    leaseProof: blkClaim.leaseProof,
    version: blkHb1.version,
    progress: 'Kettu delivered',
    checkpointRef: blkOp,
    externalRunId: 'req-e2e-52',
    kettu: {
      status: 'delivered', sessionId: 'sess-e2e-52', botId: 'bot-e2e', botName: 'E2E Bot',
      handle: '@e2ebot', host: 'local', hostLabel: 'lab-host', project: 'Pinfolio',
      deliveryStage: 'validating', deliveryError: 'reply_fence_invalid_json',
    },
  }, 'POST', 'ext-blk-hb2-' + blockedTask.id)

  await page.goto(BASE + '/tasks')
  await page.locator('.ib-row', { hasText: blockedTitle }).click()
  const blkDialog = page.getByRole('dialog')
  const blkWork = blkDialog.locator('.task-work')
  await blkWork.getByText('交付阻塞（待对账）').first().waitFor()
  await blkWork.getByText('reply_fence_invalid_json').first().waitFor()
  await blkWork.getByText(/基于原回复重试交付/).waitFor()
  await blkWork.getByText(/最后成功观察/).waitFor()
  await blkWork.getByText(/租约到期/).waitFor()
  const blkQueue = blkDialog.locator('.task-queue-section')
  await blkQueue.getByText('交付阻塞（待对账）').first().waitFor()
  assert.ok(!(await blkQueue.locator('.task-queue-attempt strong').innerText()).includes('运行中'))
  const blkText = await blkDialog.innerText()
  assert.ok(!blkText.includes('@kettu/1'))
  assert.ok(!blkText.includes(blkClaim.leaseProof))
  assert.ok(!blkText.includes(agent.token))
  await fits(blkDialog)

  // CollabPage displays the delivery issue
  await page.goto(BASE + '/collab')
  const issueCard = page.locator('section.proj-card', { hasText: '回传阻塞与待对账' })
  await issueCard.waitFor()
  await issueCard.getByText(blockedTitle).waitFor()
  await issueCard.getByText('reply_fence_invalid_json').waitFor()

  // Narrow viewport + English locale check for blocked delivery
  await page.setViewportSize({ width: 390, height: 844 })
  await page.evaluate(() => localStorage.setItem('pinboard-locale', 'en'))
  await page.goto(BASE + '/tasks')
  await page.locator('.ib-row', { hasText: blockedTitle }).click()
  const enBlk = page.getByRole('dialog').locator('.task-work')
  await enBlk.getByText('Delivery blocked (reconciliation needed)').first().waitFor()
  await enBlk.getByText('Retry delivery from reply').waitFor()
  await fits(page.getByRole('dialog'))

  assert.deepEqual(errors, [], 'unexpected console/page errors: ' + errors.join('; '))
  console.log('PASS e2e-external-work (zh/en, 1280/390, links, null session, waiting_user, invalid id, delivery_blocked, collab, no leaks)')
} finally {
  await browser.close()
}
