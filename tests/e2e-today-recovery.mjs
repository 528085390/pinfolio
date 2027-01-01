// e2e-today-recovery.mjs — Issue #54 端到端验收（独立空库实例，验证全部 4 条验收标准）
// 1. 仅存在已租约过期任务：Today Running=0、Recovery required=1，首屏可见异常警示，一键打开详情并看到租约过期提示。
// 2. 同时存在待领取、有效租约、过期未知、待验收、人工处理中 5 类任务：概览计数与筛选语义严格一致，点击后仅出现对应类别，刷新后保持一致。
// 3. 超长标题 + 1280x800 / 390x844 桌面与移动端零横向溢出，异常提示在首屏可见，无需展开技术细节。
// 4. 不修改旧任务记录或触发外部执行，仅验证只读展示与导航。
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, openSync, closeSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { chromium } from 'playwright-core'
import { CHROME } from '../tools/chrome-path.mjs'
import { isolatedEnv } from './isolation.mjs'

const PASSWORD = 'e2e-password'
const freePort = () => new Promise((resolve, reject) => {
  const srv = createServer()
  srv.on('error', reject)
  srv.listen(0, '127.0.0.1', () => {
    const port = srv.address().port
    srv.close(() => resolve(port))
  })
})

const dataDir = mkdtempSync(join(tmpdir(), 'pinfolio-i54-'))
const port = await freePort()
const logPath = join(dataDir, 'server.log')
const fd = openSync(logPath, 'a')
const cleanEnv = { ...process.env }
delete cleanEnv.PINBOARD_TOKEN
delete cleanEnv.E2E_BASE
delete cleanEnv.E2E_ONLY
delete cleanEnv.ALERT_E2E_BASE
delete cleanEnv.MAIL_E2E_BASE
const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
  cwd: process.cwd(),
  env: { ...cleanEnv, ...isolatedEnv({ dataDir, port, password: PASSWORD }),
    SERVICES_FILE: join(dataDir, 'services.json'),
    MONITOR_ACTIONS: join(dataDir, 'actions.json'),
    MONITOR_SNAPSHOT: join(dataDir, 'monitor-snapshot.md') },
  stdio: ['ignore', fd, fd],
  windowsHide: true,
})
closeSync(fd)
const base = `http://127.0.0.1:${port}`

const waitHealth = async () => {
  const start = Date.now()
  while (Date.now() - start < 60000) {
    try {
      const r = await fetch(base + '/api/health', { signal: AbortSignal.timeout(2000) })
      if (r.ok) return
    } catch { /* wait */ }
    await new Promise(r => setTimeout(r, 250))
  }
  throw new Error('Server did not become healthy')
}

let browser
try {
  await waitHealth()
  process.env.E2E_BASE = base
  process.env.PINBOARD_PASSWORD = PASSWORD
  const { login } = await import('./login.mjs')
  browser = await chromium.launch({ executablePath: CHROME || undefined, headless: true })
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(12000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await login(page, base, { pin: false })

  const api = async (path, data, method = data ? 'POST' : 'GET', headers = {}) => {
    const res = await page.request.fetch(base + '/api' + path, { method, data, headers })
    assert.ok(res.ok(), `${method} ${path} -> ${res.status()} ${await res.text()}`)
    return res.json()
  }

  const assertNoOverflow = async (label, selectors) => {
    const issues = await page.evaluate(sels => {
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

  const worker = await api('/auth/agents', {
    name: 'I54Bot',
    scopes: ['tasks:read', 'tasks:write', 'queue:claim', 'queue:report'],
    taskIds: '*',
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  })

  // 场景 1：仅存在已租约过期的任务（且带超长标题与 delivered_unconfirmed/lease_expired）
  const expiredTitle = ('I54-已过期任务-' + '用于验证租约失效且结果未知的Agent任务不会被计入执行中并能在首屏直接发现'.repeat(6)).slice(0, 200)
  const expiredTask = await api('/tasks', {
    title: expiredTitle,
    assigneeKind: 'agent',
    assigneeId: worker.id,
    queueEnabled: true,
  })
  const c1 = await api('/agent/queue/claim', { taskId: expiredTask.id, workerId: 'w-exp' }, 'POST', {
    Authorization: 'Bearer ' + worker.token,
    'Idempotency-Key': 'i54-claim-exp',
  })

  const t1 = new Date(Date.now() - 180_000).toISOString()
  const t2 = new Date(Date.now() - 120_000).toISOString()
  const trace = '@kettu/1 ' + JSON.stringify({
    status: 'delivered',
    sessionId: 'sess-i54',
    botId: 'bot-i54',
    botName: 'I54Bot',
    handle: '@i54',
    host: 'local',
    hostLabel: '',
    project: 'Pinfolio',
    firstSeen: { accepted: t1, delivered: t2 },
  })
  const db = new DatabaseSync(join(dataDir, 'pinboard.db'))
  try {
    db.prepare(`UPDATE queue_attempts SET state='expired', failure_code='lease_expired', finished_at=?, lease_until=?, progress_summary=? WHERE id=?`)
      .run(t2, t2, trace, c1.attemptId)
    db.prepare(`UPDATE tasks SET queue_state='unknown' WHERE id=?`).run(expiredTask.id)
  } finally {
    db.close()
  }

  const snapshotBefore = await api('/tasks/' + expiredTask.id)

  // 1280x800 与 390x844 首屏验收
  const selectors = ['.today-page', '.today-status-strip', '.today-status-pill', '.today-recovery', '.today-queue', '.today-entry-title']
  for (const vp of [{ width: 1280, height: 800, label: '1280x800' }, { width: 390, height: 844, label: '390x844' }]) {
    await page.setViewportSize({ width: vp.width, height: vp.height })
    await page.goto(base + '/today')
    await page.locator('.today-status-pill', { hasText: '执行中' }).locator('strong', { hasText: '0' }).waitFor()
    await page.locator('.today-status-pill', { hasText: '待恢复' }).locator('strong', { hasText: '1' }).waitFor()

    const recCard = page.locator('.today-recovery')
    await recCard.waitFor()
    await recCard.getByText('租约已过期', { exact: true }).waitFor()
    await recCard.getByText('已交付回复', { exact: true }).waitFor()
    const box = await recCard.boundingBox()
    assert.ok(box && box.y < vp.height * 0.75, `${vp.label}: recovery alert must be visible above the fold (y=${box?.y})`)

    const titleSpan = recCard.locator('.today-entry-title')
    const h = await titleSpan.evaluate(el => el.getBoundingClientRect().height)
    assert.ok(h <= 46, `${vp.label}: expired task long title height ${h}px exceeds 2 lines`)
    await assertNoOverflow(`i54-only-expired-${vp.label}`, selectors)
  }

  // 一键打开该过期任务，无需展开技术细节即可看见异常提示
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.locator('.today-recovery .today-entry').first().click()
  const dialog = page.getByRole('dialog')
  await dialog.getByText(/租约已过期 · 状态未知 \/ 待恢复/).waitFor()
  assert.equal(await dialog.locator('.task-work-details').getAttribute('open'), null)
  await page.getByRole('button', { name: '关闭', exact: true }).click()

  // 英文界面检查
  await page.evaluate(() => localStorage.setItem('pinboard-locale', 'en'))
  await page.goto(base + '/today')
  await page.locator('.today-status-pill', { hasText: 'Running' }).locator('strong', { hasText: '0' }).waitFor()
  await page.locator('.today-status-pill', { hasText: 'Recovery required' }).locator('strong', { hasText: '1' }).waitFor()
  await page.locator('.today-recovery').getByText('Lease expired', { exact: true }).waitFor()
  await assertNoOverflow('i54-en-1280', selectors)
  await page.evaluate(() => localStorage.removeItem('pinboard-locale'))

  // 场景 2：同时添加 待领取、有效租约、待验收、人工处理中
  const queuedTask = await api('/tasks', {
    title: 'I54-待领取任务',
    assigneeKind: 'agent',
    assigneeId: worker.id,
    queueEnabled: true,
  })
  const activeTask = await api('/tasks', {
    title: 'I54-有效租约任务',
    assigneeKind: 'agent',
    assigneeId: worker.id,
    queueEnabled: true,
  })
  await api('/agent/queue/claim', { taskId: activeTask.id, workerId: 'w-act' }, 'POST', {
    Authorization: 'Bearer ' + worker.token,
    'Idempotency-Key': 'i54-claim-act',
  })
  const reviewTask = await api('/tasks', { title: 'I54-待验收任务' })
  await api(`/tasks/${reviewTask.id}/submit`, { version: reviewTask.version, summary: 'Done' })
  const manualTask = await api('/tasks', { title: 'I54-人工处理中任务' })
  await api(`/tasks/${manualTask.id}`, { version: manualTask.version, status: 'doing' }, 'PATCH')

  await page.goto(base + '/today')
  await page.locator('.today-status-pill', { hasText: '待领取' }).locator('strong', { hasText: '1' }).waitFor()
  await page.locator('.today-status-pill', { hasText: '执行中' }).locator('strong', { hasText: '1' }).waitFor()
  await page.locator('.today-status-pill', { hasText: '待恢复' }).locator('strong', { hasText: '1' }).waitFor()
  await page.locator('.today-status-pill', { hasText: '人工处理中' }).locator('strong', { hasText: '1' }).waitFor()
  await page.locator('.today-status-pill', { hasText: '待我验收' }).locator('strong', { hasText: '1' }).waitFor()

  // 验证每个概览点击后只出现对应类别，且刷新页面后状态保持一致
  const checks = [
    { pill: '待领取', expected: 'I54-待领取任务', url: '/tasks?execution=queued' },
    { pill: '执行中', expected: 'I54-有效租约任务', url: '/tasks?execution=running' },
    { pill: '待恢复', expected: 'I54-已过期任务', url: '/tasks?execution=recovery' },
    { pill: '人工处理中', expected: 'I54-人工处理中任务', url: '/tasks?execution=manual' },
    { pill: '待我验收', expected: 'I54-待验收任务', url: '/tasks?view=in_review' },
  ]
  for (const c of checks) {
    await page.goto(base + '/today')
    await page.locator('.today-status-pill', { hasText: c.pill }).click()
    await page.waitForURL(base + c.url)
    await page.locator('.tasks-page .ib-row').first().waitFor()
    assert.equal(await page.locator('.tasks-page .ib-row').count(), 1, `Expected 1 row for ${c.pill}`)
    assert.ok((await page.locator('.tasks-page .ib-row').innerText()).includes(c.expected))

    // 刷新页面，筛选状态与列表严格保持一致
    await page.reload()
    await page.locator('.tasks-page .ib-row').first().waitFor()
    assert.equal(new URL(page.url()).search, new URL(base + c.url).search)
    assert.equal(await page.locator('.tasks-page .ib-row').count(), 1, `Expected 1 row after reload for ${c.pill}`)
    assert.ok((await page.locator('.tasks-page .ib-row').innerText()).includes(c.expected))
  }

  // 验证原过期任务记录未被 UI 导航或读取改动
  const snapshotAfter = await api('/tasks/' + expiredTask.id)
  assert.equal(snapshotAfter.version, snapshotBefore.version)
  assert.equal(snapshotAfter.status, 'doing')
  assert.equal(snapshotAfter.queueState, 'unknown')
  assert.equal(snapshotAfter.queueFencingEpoch, snapshotBefore.queueFencingEpoch)
  assert.ok(queuedTask.id > 0)

  assert.deepEqual(errors, [], 'Unexpected page errors: ' + errors.join('; '))
  console.log('PASS e2e-today-recovery: Issue #54 acceptance 1-4 (expired Running=0, recovery alert above fold, 5-bucket filter & reload persistence, zero mutation)')
} finally {
  if (browser) await browser.close()
  if (child.exitCode === null) {
    child.kill()
    await new Promise(resolve => {
      const t = setTimeout(resolve, 5000)
      child.once('exit', () => { clearTimeout(t); resolve() })
    })
  }
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
}
