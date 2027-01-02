// 复用 Today 的独立空库，合成已失效租约与最后一次外部取消回执。
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { withTodayPage } from './today-fixture.mjs'

await withTodayPage(async ({ page, api, base, dataDir, assertNoOverflow }) => {
  const project = await api('/projects', { name: 'Atlas', description: 'Release checklist' })
  const worker = await api('/auth/agents', {
    name: 'AtlasBot', taskIds: '*', expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    scopes: ['tasks:read', 'tasks:write', 'queue:claim', 'queue:report'],
  })
  const add = async (title, fields = {}) => ({ title, ...await api('/tasks', {
    projectId: project.id, projectVersion: project.version, title, ...fields,
  }, 'POST', { 'Idempotency-Key': 'atlas-' + title.replaceAll(' ', '-') }) })
  const queue = { assigneeKind: 'agent', assigneeId: worker.id, queueEnabled: true }
  const claim = taskId => api('/agent/queue/claim', { taskId, workerId: 'worker' }, 'POST', {
    Authorization: 'Bearer ' + worker.token, 'Idempotency-Key': 'claim-' + taskId,
  })
  const done = await add('Write release notes')
  await api('/tasks/' + done.id + '/approve', { version: done.version })
  const cancelled = await add('Retire old draft')
  await api('/tasks/' + cancelled.id + '/cancel', { version: cancelled.version })
  const review = await add('Review translations')
  await api('/tasks/' + review.id + '/submit', { version: review.version, summary: 'Ready' })
  const manual = await add('Check accessibility')
  await api('/tasks/' + manual.id, { version: manual.version, status: 'doing' }, 'PATCH')
  const queued = await add('Check links', queue)
  const running = await add('Verify samples', queue)
  const active = await claim(running.id)
  const expired = await add('Validate export', { ...queue, priority: 'high' })
  const stale = await claim(expired.id)
  const past = new Date().toISOString()
  const trace = '@kettu/1 ' + JSON.stringify({
    status: 'cancelled', sessionId: 'sample', botId: 'atlas', botName: 'AtlasBot', handle: '@atlas',
    host: 'local', hostLabel: '', project: project.name, firstSeen: { accepted: past, cancelled: past },
  })
  const db = new DatabaseSync(join(dataDir, 'pinboard.db'))
  try {
    db.prepare("UPDATE queue_attempts SET state='running' WHERE id=?").run(active.attemptId)
    db.prepare("UPDATE tasks SET queue_state='running' WHERE id=?").run(running.id)
    db.prepare(`UPDATE queue_attempts SET state='expired', failure_code='lease_expired',
      finished_at=?, lease_until=?, progress_summary=? WHERE id=?`).run(past, past, trace, stale.attemptId)
    db.prepare("UPDATE tasks SET queue_state='unknown' WHERE id=?").run(expired.id)
    const snapshot = () => [
      db.prepare('SELECT id,version,status,queue_state,queue_fencing_epoch FROM tasks ORDER BY id').all(),
      db.prepare('SELECT id,version,state,attempt_no FROM queue_attempts ORDER BY id').all(),
    ]
    const before = snapshot()
    const writes = []
    page.on('request', r => {
      if (r.method() !== 'GET' && /\/api\/(tasks|agent\/queue|projects)\b/.test(r.url())) writes.push(r.method())
    })
    const progress = page.locator('.proj-progress')
    const priority = page.locator('.proj-next .proj-task-row')
    const tasks = page.locator('.proj-tasks')
    const rows = tasks.locator('.proj-task-row')
    const row = task => rows.filter({ hasText: task.title })
    const text = (el, value) => el.getByText(value, { exact: true }).waitFor()
    for (const lang of ['zh', 'en']) {
      const en = lang === 'en'
      await page.evaluate(lang => localStorage.setItem('pinboard-locale', lang), lang)
      const unknown = en ? 'Status unknown / awaiting recovery' : '状态未知 / 待恢复'
      const lease = en ? 'Lease expired' : '租约已过期'
      const external = en ? 'Last external status · Cancelled' : '最后外部状态 · 已取消'
      const recovery = en ? 'Recovery required' : '待恢复 / 需确认'
      const filter = tasks.getByLabel(en ? 'All execution stages' : '全部执行阶段')
      const check = async () => {
        await text(progress, recovery + ' 1')
        await text(progress, (en ? 'Running (active lease)' : '有效租约执行中') + ' 1')
        assert.equal(await progress.locator('progress').getAttribute('value'), '1')
        assert.equal(await progress.locator('progress').getAttribute('max'), '6')
        for (const el of [priority, row(expired)]) {
          for (const label of [unknown, lease, external, en ? 'In progress' : '进行中']) await text(el, label)
        }
        assert.equal(await rows.count(), 7)
      }
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: width === 1280 ? 860 : 844 })
        const shot = async state => {
          if (process.env.QA_SCREENSHOT_DIR) await page.screenshot({
            path: join(process.env.QA_SCREENSHOT_DIR, `issue58-${lang}-${width}-${state}.png`),
          })
        }
        await page.goto(base + '/projects?project=' + project.id)
        await check()
        for (const [task, label] of [[running, en ? 'Running' : '执行中'], [queued, en ? 'Queued' : '待领取'],
          [manual, en ? 'Manual in progress' : '人工处理中'], [review, en ? 'Awaiting my review' : '待我验收'],
          [done, en ? 'Done' : '已完成'], [cancelled, en ? 'Cancelled' : '已取消']]) await text(row(task), label)
        await assertNoOverflow(lang + width, ['.proj-progress', '.proj-next', '.proj-tasks', '.proj-task-row', '.proj-task-row .ib-meta'])
        await page.locator('.proj-head').evaluate(el => el.scrollIntoView({ block: 'start' }))
        await shot('overview')
        await filter.selectOption('running')
        await text(row(running), en ? 'Running' : '执行中')
        assert.equal(await rows.count(), 1)
        await filter.selectOption('recovery')
        await text(row(expired), unknown)
        assert.equal(await rows.count(), 1)
        await text(progress, recovery + ' 1')
        await tasks.evaluate(el => el.scrollIntoView({ block: 'center' }))
        await shot('filter')
        await row(expired).click()
        const dialog = page.getByRole('dialog')
        const warning = dialog.locator('.task-work .task-warning', { hasText: lease })
        await warning.waitFor()
        await text(dialog, en ? 'Last confirmed · Cancelled' : '最近确认 · 已取消')
        await warning.evaluate(el => el.scrollIntoView({ block: 'center' }))
        await shot('detail')
        await dialog.getByRole('button', { name: en ? 'Close' : '关闭', exact: true }).click()
        await tasks.getByRole('button', { name: en ? 'Clear filters' : '清空筛选' }).click()
        await row(done).waitFor()
        await check()
        await page.reload()
        await check()
      }
      for (const [path, selector] of [['today', '.today-recovery-entry'], ['tasks?execution=recovery', '.tasks-page .ib-row'],
        ['collab', '.collab-task-row']]) {
        await page.goto(base + '/' + path)
        const item = page.locator(selector, { hasText: expired.title })
        await text(item, unknown)
        await text(item, lease)
      }
    }
    assert.deepEqual(writes, [])
    assert.deepEqual(snapshot(), before)
    // 未清扫的租约也必须在刷新后退出执行中。
    await page.goto(base + '/projects?project=' + project.id)
    await text(progress, 'Running (active lease) 1')
    db.prepare('UPDATE queue_attempts SET lease_until=? WHERE id=?').run(past, active.attemptId)
    await page.reload()
    await text(progress, 'Running (active lease) 0')
    await text(progress, 'Recovery required 2')
    await text(row(running), 'Lease expired')
  } finally { db.close() }
})
console.log('PASS project execution: zh/en, desktop/mobile, recovery, filters, details, refresh and read-only navigation')
