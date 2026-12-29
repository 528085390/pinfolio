import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { CHROME } from '../tools/chrome-path.mjs'

const dataDir = mkdtempSync(join(tmpdir(), 'e2e-automation-'))
process.env.PINBOARD_DATA = dataDir
process.env.PINFOLIO_TEST_MODE = '1'
delete process.env.DATABASE_URL
delete process.env.TEST_DATABASE_URL

const { db } = await import('../server/db.js')
const { startServer, container } = await import('../server/app.js')
const handle = await startServer({ port: 0, hostname: '127.0.0.1' })

const browser = await chromium.launch({ executablePath: CHROME })
try {
  // Seed 500 synthetic notes + 60 synthetic tasks + 1 monitor + 1 disabled-safe channel + 1 event
  const nowIso = new Date().toISOString()
  db.exec('BEGIN')
  const insNote = db.prepare('INSERT INTO notes(content,pinned,done,archived,created_at,updated_at) VALUES(?,0,0,0,?,?)')
  for (let i = 1; i <= 500; i++) {
    insNote.run(`Synthetic note #${i} for #29 automation baseline`, nowIso, nowIso)
  }
  const insTask = db.prepare(
    `INSERT INTO tasks(title,description,status,priority,assignee_kind,assignee_id,assignee_name,
      created_by_kind,created_by_id,created_by_name,source_kind,version,created_at,updated_at)
     VALUES(?,?,'todo','normal','owner','owner','owner','owner','owner','owner','manual',1,?,?)`,
  )
  for (let i = 1; i <= 60; i++) {
    insTask.run(`Synthetic task #${i}`, `Baseline task description ${i}`, nowIso, nowIso)
  }
  const monRes = db.prepare(
    `INSERT INTO monitors(name,type,url,interval,retry_interval,active,group_name,created_at,updated_at)
     VALUES('edge-prod','http','https://example.test',60,5,1,'prod',?,?)`,
  ).run(nowIso, nowIso)
  const monitorId = Number(monRes.lastInsertRowid)
  db.prepare(
    `INSERT INTO notification_channels(kind,enabled,events,target,gap,retries,timeout)
     VALUES('webhook',1,',down,recovered,','enc:v1:never-expose',30,3,10)`,
  ).run()
  db.exec('COMMIT')

  const ev1 = await container.identity.events.publish({
    type: 'monitor.incident.opened',
    source: 'monitor',
    sourceKey: 'monitor:incident:9001:opened',
    resourceKind: 'monitor',
    resourceId: String(monitorId),
    occurredAt: nowIso,
    severity: 'critical',
    summary: 'Edge probe down in prod',
    payload: { incidentId: 9001, monitorId, kind: 'down' },
  })

  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(15000)
  const consoleErrors = []
  const failedRequests = []
  page.on('pageerror', err => consoleErrors.push(err.message))
  page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()) })
  page.on('response', res => { if (res.status() >= 400 && !res.url().includes('/api/auth/state')) failedRequests.push(`${res.status()} ${res.url()}`) })

  // Setup owner password via browser (two password fields: new + confirm)
  await page.goto(handle.url, { waitUntil: 'networkidle' })
  await page.waitForSelector('input[type="password"]', { timeout: 15000 })
  const pwInputs = page.locator('input[type="password"]')
  const pwCount = await pwInputs.count()
  for (let i = 0; i < pwCount; i++) {
    await pwInputs.nth(i).fill('automation-e2e-pass')
  }
  await page.locator('button[type="submit"]').click()
  await page.waitForSelector('.nav-item', { timeout: 15000 })

  // Measure API pagination & baseline latency/memory on 500 notes / 60 tasks
  const cookies = await page.context().cookies()
  const cookieHeader = cookies.map(c => `${c.name}=${c.value}`).join('; ')
  const bench = async path => {
    const t0 = performance.now()
    const res = await fetch(handle.url + path, { headers: { cookie: cookieHeader } })
    const body = await res.json()
    return { status: res.status, ms: Number((performance.now() - t0).toFixed(1)), count: Array.isArray(body) ? body.length : body.items?.length ?? 0, total: res.headers.get('x-total-count') ?? body.total ?? null }
  }
  const notesBench = await bench('/api/notes?limit=50&offset=0')
  const tasksBench = await bench('/api/tasks?limit=20')
  const autoBench = await bench('/api/automation-rules')
  const optBench = await bench('/api/automation-rules/options')
  const rssMb = Number((process.memoryUsage().rss / 1024 / 1024).toFixed(1))

  assert.equal(notesBench.status, 200)
  assert.equal(notesBench.count, 50)
  assert.equal(Number(notesBench.total), 500)
  assert.equal(tasksBench.status, 200)
  assert.equal(tasksBench.count, 20)
  assert.equal(Number(tasksBench.total), 60)
  assert.equal(autoBench.status, 200)
  assert.equal(optBench.status, 200)

  // Navigate to Settings -> Automation rules (desktop 1280x800)
  await page.locator('.nav-item', { hasText: '设置' }).click()
  await page.locator('#sec-automation').scrollIntoViewIfNeeded()
  const card = page.locator('.auto-card')
  await card.getByText('自动化规则', { exact: true }).waitFor()
  await card.getByText('尚未创建自动化规则').waitFor()

  // Create draft rule using the "当……发生 / 且……满足 / 就……" editor
  await card.getByRole('button', { name: '新建规则', exact: true }).click()
  await card.getByLabel('规则名称').fill('Prod monitor triage')
  await card.locator('.auto-editor input[type="checkbox"]').nth(1).check() // suggest
  await card.getByRole('button', { name: '保存', exact: true }).click()
  await card.getByText('规则草稿已创建（默认禁用）').waitFor()
  await card.getByText('#1 · Prod monitor triage').waitFor()
  await card.getByText('已暂停').waitFor()

  // Dry run preview (synthetic fixture + real event)
  await card.getByRole('button', { name: '试运行', exact: true }).click()
  await card.getByRole('button', { name: '用安全合成样本试运行', exact: true }).click()
  await card.locator('.auto-preview-out').getByText('event:0:create_task:owner').waitFor()

  await card.getByLabel('选择真实事件或输入事件 ID').fill(String(ev1.id))
  await card.getByRole('button', { name: '试运行真实事件', exact: true }).click()
  await card.locator('.auto-preview-out').getByText(`event:${ev1.id}:create_task:owner`).waitFor()
  await card.getByRole('button', { name: '关闭', exact: true }).click()

  // Verify read-only preview did NOT create any task (still 60 tasks)
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM tasks').get().c, 60)

  // Enable rule, publish a new event, run automation tick, inspect runs
  await card.getByRole('button', { name: '启用', exact: true }).click()
  await card.getByText('规则已启用（仅处理之后的新事件）').waitFor()
  await container.identity.events.publish({
    type: 'monitor.incident.opened',
    source: 'monitor',
    sourceKey: 'monitor:incident:9002:opened',
    resourceKind: 'monitor',
    resourceId: String(monitorId),
    occurredAt: new Date().toISOString(),
    severity: 'critical',
    summary: 'Post-enable down',
    payload: { incidentId: 9002, monitorId, kind: 'down' },
  })
  const tick = await container.identity.automation.tick()
  assert.equal(tick.planned, 1)
  assert.equal(tick.succeeded, 2)

  await card.getByRole('button', { name: '运行记录', exact: true }).click()
  await card.locator('.auto-run-item').getByText('执行成功').first().waitFor()
  await card.locator('.auto-run-item').getByText(/task:\d+/).waitFor()

  // Narrow viewport (~390px) overflow check across light/dark themes
  await page.setViewportSize({ width: 390, height: 844 })
  for (const theme of ['light', 'dark']) {
    await page.evaluate(v => { document.documentElement.dataset.theme = v }, theme)
    const overflow = await card.evaluate(el => el.scrollWidth - el.clientWidth)
    assert.ok(overflow <= 1, `Narrow 390px overflow in ${theme}: ${overflow}px`)
  }

  // English locale smoke check
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.evaluate(() => { localStorage.setItem('pinboard-locale', 'en') })
  await page.reload({ waitUntil: 'networkidle' })
  await page.locator('.nav-item', { hasText: 'Settings' }).click()
  await page.locator('#sec-automation').scrollIntoViewIfNeeded()
  await page.locator('.auto-card').getByText('Automation rules').waitFor()
  await page.locator('.auto-card').getByText('Prod monitor triage').waitFor()

  assert.deepEqual(consoleErrors, [], 'Unexpected console/page errors: ' + consoleErrors.join(' | '))
  assert.deepEqual(failedRequests, [], 'Unexpected 4xx/5xx responses: ' + failedRequests.join(' | '))

  console.log(JSON.stringify({
    ok: true,
    benchmarks: { notesBench, tasksBench, autoBench, optBench, rssMb },
    tick,
    viewportsChecked: ['1280x800', '390x844'],
    localesChecked: ['zh-CN', 'en'],
  }, null, 2))
} finally {
  await browser.close()
  await handle.close()
  try { db.close() } catch { /* ignore */ }
  try { rmSync(dataDir, { recursive: true, force: true }) } catch { /* ignore */ }
}
