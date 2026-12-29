import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { BASE } from './env.mjs'
import { CHROME } from '../tools/chrome-path.mjs'
import { login } from './login.mjs'

const browser = await chromium.launch({ executablePath: CHROME })
try {
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 844 }, reducedMotion: 'reduce' })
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
    const headers = { Authorization: 'Bearer ' + token }
    if (key) headers['Idempotency-Key'] = key
    const res = await fetch(BASE + '/api/' + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      ...(data ? { body: JSON.stringify(data) } : {}),
    })
    const body = await res.json().catch(() => ({}))
    assert.ok(res.ok, `agent ${method} ${path} -> ${res.status}: ${JSON.stringify(body)}`)
    return body
  }

  const fits = async (dialog) => {
    for (const el of [dialog, page.locator('.tasks-page')]) {
      const ok = await el.evaluate(n => n.scrollWidth <= n.clientWidth + 1)
      assert.ok(ok, 'horizontal overflow detected at viewport ' + JSON.stringify(page.viewportSize()))
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
  }

  const agent = await ownerApi('auth/agents', {
    name: 'e2e-refresh-worker-' + Date.now(),
    scopes: ['tasks:read', 'tasks:write', 'queue:claim', 'queue:report'],
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  })

  const title = 'RefreshE2E-' + Date.now()
  const created = await ownerApi('tasks', {
    title,
    description: 'Initial synthetic spec',
    assigneeKind: 'agent',
    assigneeId: String(agent.id),
    queueEnabled: true,
    queuePolicy: 'manual_only',
    queueLeaseTtlS: 300,
    queueMaxAttempts: 1,
  })
  const taskId = created.id

  await page.goto(BASE + '/tasks')
  await page.locator('.ib-row', { hasText: title }).click()
  const dialog = page.getByRole('dialog')
  await dialog.locator('h3', { hasText: title }).waitFor()
  assert.equal(await dialog.locator('header strong').textContent(), '任务详情 #' + taskId)

  // Persistent Refresh button & sync status visible immediately on open
  const refreshBtn = dialog.locator('.task-panel-header').getByRole('button', { name: '刷新', exact: true })
  await refreshBtn.waitFor()
  await dialog.locator('.task-sync-bar', { hasText: '更新于' }).waitFor()
  await dialog.locator('.task-sync-bar', { hasText: '每 5 秒自动同步' }).waitFor()
  await dialog.getByText('待领取').waitFor()
  await dialog.locator('.task-panel-title .proj-badge', { hasText: 'v1' }).waitFor()

  // 1) External claim -> manual refresh updates task version, status and lease
  const avail = await agentApi(agent.token, 'agent/queue/available', undefined, 'GET')
  const found = avail.items.find(x => x.id === taskId)
  assert.ok(found, 'task should be available to agent')
  const claimed = await agentApi(agent.token, 'agent/queue/claim', {
    taskId, workerId: 'refresh-runner-1', operationId: 'op-refresh-' + taskId,
  }, 'POST', 'refresh-claim-' + taskId)

  await refreshBtn.click()
  await dialog.locator('.task-panel-title .proj-badge', { hasText: 'v' + claimed.taskVersion }).waitFor()
  await dialog.locator('.ib-meta .ib-source', { hasText: '进行中' }).waitFor()
  await dialog.getByText('尝试版本 v1').waitFor()
  await dialog.locator('.task-queue-attempt').getByText(/refresh-runner-1/).waitFor()

  // 2) External heartbeat (task.version unchanged!) -> auto-refresh sees update within 10s WITHOUT clicking
  const hb1 = await agentApi(agent.token, `agent/queue/attempts/${claimed.attemptId}/heartbeat`, {
    fencingEpoch: claimed.fencingEpoch,
    leaseProof: claimed.leaseProof,
    version: claimed.version,
    progress: 'Compared two synthetic providers',
    checkpointRef: 'qa:bench',
    externalRunId: 'run-43',
  }, 'POST', 'refresh-hb1-' + taskId)
  assert.equal(hb1.version, 2)
  assert.equal(hb1.taskVersion, claimed.taskVersion)

  const autoStart = Date.now()
  await dialog.getByText('Compared two synthetic providers').waitFor({ timeout: 9500 })
  const autoMs = Date.now() - autoStart
  assert.ok(autoMs <= 10000, `auto-refresh took ${autoMs}ms (>10s)`)
  await dialog.getByText('qa:bench').waitFor()
  await dialog.getByText('run-43').waitFor()
  await dialog.getByText('尝试版本 v2').waitFor()
  await dialog.locator('.task-panel-title .proj-badge', { hasText: 'v' + claimed.taskVersion }).waitFor()
  console.log(`PASS manual refresh after claim + auto-refresh heartbeat in ${autoMs}ms (task v${claimed.taskVersion}, attempt v2)`)

  // 3) Race condition: late older attempt response must NOT overwrite newer heartbeat
  const releaseStale = Promise.withResolvers()
  const staleUrl = `${BASE}/api/tasks/${taskId}/attempts`
  await page.route(staleUrl, async route => {
    const response = await route.fetch()
    await releaseStale.promise
    await route.fulfill({ response }).catch(() => {})
  }, { times: 1 })
  const heldReq = page.waitForRequest(r => r.url() === staleUrl)
  await refreshBtn.click()
  await heldReq

  const hb2 = await agentApi(agent.token, `agent/queue/attempts/${claimed.attemptId}/heartbeat`, {
    fencingEpoch: claimed.fencingEpoch,
    leaseProof: claimed.leaseProof,
    version: hb1.version,
    progress: 'Second heartbeat step',
    checkpointRef: 'qa:bench-2',
  }, 'POST', 'refresh-hb2-' + taskId)
  assert.equal(hb2.version, 3)

  // Manual refresh aborts the held request and pulls hb2
  await refreshBtn.click()
  await dialog.getByText('Second heartbeat step').waitFor()
  await dialog.getByText('尝试版本 v3').waitFor()
  releaseStale.resolve()
  await page.waitForTimeout(300)
  await dialog.getByText('Second heartbeat step').waitFor()
  await dialog.getByText('尝试版本 v3').waitFor()
  console.log('PASS late stale response does not overwrite newer lease progress')

  // 4) Offline mode: keep old snapshot visible + explicit stale/offline notice -> recover on reconnect
  const prevSyncText = await dialog.locator('.task-sync-bar').innerText()
  assert.match(prevSyncText, /更新于/)
  await context.setOffline(true)
  await refreshBtn.click()
  await dialog.locator('.task-sync-bar.is-stale', { hasText: /离线 · 显示旧快照（更新于/ }).waitFor()
  await dialog.getByText('Second heartbeat step').waitFor()

  const hb3 = await agentApi(agent.token, `agent/queue/attempts/${claimed.attemptId}/heartbeat`, {
    fencingEpoch: claimed.fencingEpoch,
    leaseProof: claimed.leaseProof,
    version: hb2.version,
    progress: 'Recovered heartbeat step',
    checkpointRef: 'qa:bench-3',
  }, 'POST', 'refresh-hb3-' + taskId)
  await context.setOffline(false)
  //online event may trigger auto-recovery before clicking Retry; wait briefly or click Retry
  const retryBtn = dialog.locator('.task-sync-bar').getByRole('button', { name: '重试', exact: true })
  if (await retryBtn.isVisible().catch(() => false)) {
    await retryBtn.click().catch(() => {})
  }
  await dialog.getByText('Recovered heartbeat step').waitFor()
  await dialog.getByText('尝试版本 v4').waitFor()
  assert.equal(await dialog.locator('.task-sync-bar.is-stale').count(), 0)
  console.log('PASS offline preserves old snapshot with stale timestamp and recovers cleanly')

  // 5) Draft protection on server version bump: editor form + progress note draft
  await dialog.getByRole('button', { name: '编辑任务', exact: true }).click()
  const descInput = dialog.getByLabel('任务说明')
  await descInput.fill('local unsaved edit draft')
  const noteInput = dialog.getByPlaceholder('输入纯文本进度备注（不含附件）')
  await noteInput.fill('local unsaved progress note')

  const cur = await ownerApi('tasks/' + taskId)
  await ownerApi('tasks/' + taskId, { version: cur.version, priority: 'high' }, 'PATCH')

  await refreshBtn.click()
  await dialog.locator('.task-update-banner', { hasText: `服务端已更新至 v${cur.version + 1}（当前显示 v${cur.version}），本地草稿已保留。` }).waitFor()
  assert.equal(await descInput.inputValue(), 'local unsaved edit draft')
  assert.equal(await noteInput.inputValue(), 'local unsaved progress note')
  assert.ok(await dialog.getByRole('button', { name: '保存修改', exact: true }).isDisabled())
  assert.ok(await dialog.getByRole('button', { name: '保存备注', exact: true }).isDisabled())

  await dialog.getByRole('button', { name: '检查更新', exact: true }).click()
  await dialog.locator('.task-update-diff', { hasText: `v${cur.version} → v${cur.version + 1}` }).waitFor()
  await dialog.locator('.task-update-diff', { hasText: '高优先级' }).waitFor()

  // Cancel confirm keeps editor draft intact
  let confirmCount = 0
  let acceptConfirm = false
  page.on('dialog', async d => {
    confirmCount += 1
    await (acceptConfirm ? d.accept() : d.dismiss())
  })
  await dialog.getByRole('button', { name: '应用更新', exact: true }).click()
  assert.equal(confirmCount, 1)
  assert.equal(await descInput.inputValue(), 'local unsaved edit draft')

  // Accept confirm applies server version while keeping text note draft
  acceptConfirm = true
  await dialog.getByRole('button', { name: '应用更新', exact: true }).click()
  assert.equal(confirmCount, 2)
  await dialog.locator('.task-panel-title .proj-badge', { hasText: 'v' + (cur.version + 1) }).waitFor()
  assert.equal(await dialog.locator('.task-update-banner').count(), 0)
  assert.equal(await noteInput.inputValue(), 'local unsaved progress note')

  // Save note draft against the new version
  await dialog.getByRole('button', { name: '保存备注', exact: true }).click()
  await dialog.getByText('local unsaved progress note').waitFor()
  console.log('PASS draft protection, diff review, disabled stale write, confirm apply, and note preservation')

  // 6) Responsive check at 1280x844 and 390x844 (zh & en)
  await fits(dialog)
  await page.setViewportSize({ width: 390, height: 844 })
  for (const [theme, style] of [['light', 'paper'], ['dark', 'glass']]) {
    await page.evaluate(v => Object.assign(document.documentElement.dataset, v), { theme, style })
    await fits(dialog)
  }

  // 7) Close & route switch stop polling (no ongoing requests for > 6.5s)
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  await page.locator('.nav-item[data-page="notes"]').click()
  let strayRequests = 0
  const countStray = req => {
    if (req.url().includes(`/api/tasks/${taskId}`)) strayRequests += 1
  }
  page.on('request', countStray)
  await page.waitForTimeout(6500)
  page.off('request', countStray)
  assert.equal(strayRequests, 0, `expected 0 task detail requests after close/route switch, got ${strayRequests}`)
  console.log('PASS polling stops after dialog close and route switch')

  // 8) External submit -> owner approve -> closed task stops polling; English UI check
  const latestTask = await ownerApi('tasks/' + taskId)
  await agentApi(agent.token, `agent/queue/attempts/${claimed.attemptId}/submit`, {
    fencingEpoch: claimed.fencingEpoch,
    leaseProof: claimed.leaseProof,
    version: hb3.version,
    taskVersion: latestTask.version,
    summary: 'Final benchmark delivery',
  }, 'POST', 'refresh-submit-' + taskId)

  await page.evaluate(() => localStorage.setItem('pinboard-locale', 'en'))
  await page.goto(BASE + '/tasks')
  await page.locator('.ib-row', { hasText: title }).click()
  await dialog.getByRole('button', { name: 'Refresh', exact: true }).waitFor()
  await dialog.locator('.task-sync-bar', { hasText: 'Updated ' }).waitFor()
  await dialog.locator('.task-sync-bar', { hasText: 'Auto-sync every 5s' }).waitFor()
  await dialog.getByText('Final benchmark delivery').waitFor()
  await fits(dialog)

  await dialog.getByRole('button', { name: 'Approve', exact: true }).click()
  await dialog.getByRole('button', { name: 'Reopen', exact: true }).waitFor()
  assert.equal(await dialog.locator('.task-sync-bar', { hasText: 'Auto-sync every 5s' }).count(), 0)
  let closedPolls = 0
  const countClosed = req => {
    if (req.url().includes(`/api/tasks/${taskId}`)) closedPolls += 1
  }
  page.on('request', countClosed)
  await page.waitForTimeout(6500)
  page.off('request', countClosed)
  assert.equal(closedPolls, 0, `expected 0 polls on done task, got ${closedPolls}`)
  console.log('PASS English UI at 390px, submit/approve flow, and closed task stops polling')

  assert.deepEqual(errors, [], 'unexpected console/page errors: ' + errors.join('; '))
  console.log('PASS e2e-task-refresh')
} finally {
  await browser.close()
}
