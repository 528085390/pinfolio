// #55：独立空库，先看纯待办首屏，再在同一页面刷新出待恢复、执行中和待验收。
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { withTodayPage } from './today-fixture.mjs'

await withTodayPage(async ({ page, api, base, dataDir, assertNoOverflow }) => {
  const screens = [{ width: 1280, height: 800 }, { width: 390, height: 844 }]
  const selectors = ['.today-page', '.today-status-strip', '.today-status-pill', '.today-grid',
    '.today-queue', '.today-entry', '.ib-capture', '.today-empty']
  const pill = name => page.locator('.today-status-pill', { hasText: name })
  const queue = name => page.locator('.today-queue').filter({ has: page.getByRole('button', { name, exact: true }) })
  const button = name => page.getByRole('button', { name, exact: true })
  const ready = async () => {
    await queue('待办').locator('.today-more').waitFor()
    await page.locator('.today-grid [role=status]').first().waitFor({ state: 'hidden' })
    await page.locator('.today-status-pill strong', { hasText: '…' }).first().waitFor({ state: 'hidden' })
    await page.evaluate(() => document.fonts.ready)
  }
  const emptyFilters = [
    ['待领取', 'execution=queued'], ['执行中', 'execution=running'], ['待恢复', 'execution=recovery'],
    ['人工处理中', 'execution=manual'], ['待我验收', 'view=in_review'],
  ]
  for (let i = 1; i <= 8; i++) await api('/tasks', { title: 'I55-待办-' + i })
  for (const screen of screens) {
    await page.setViewportSize(screen)
    await page.goto(base + '/today')
    await ready()
    const todo = queue('待办')
    assert.equal(await todo.locator('.today-count').innerText(), '8')
    assert.equal(await todo.locator('.today-entry').count(), 5)
    assert.equal(await todo.locator('.today-more').innerText(), '还有 3 条 · 查看更多')
    const visible = await todo.locator('.today-entry').evaluateAll(rows => {
      const content = document.querySelector('.content')
      const limit = Math.min(innerHeight, content.getBoundingClientRect().bottom)
      return rows.filter(row => {
        const r = row.getBoundingClientRect()
        return r.top >= 0 && r.bottom <= limit && row.contains(document.elementFromPoint(r.x + 10, r.bottom - 2))
      }).length
    })
    console.log(screen.width + 'px: ' + visible + '/5 fully visible, first row y=' +
      Math.round((await todo.locator('.today-entry').first().boundingBox()).y))
    assert.ok(visible >= (screen.width === 390 ? 3 : 4), '待办列表必须在首屏可见')
    assert.deepEqual(await page.locator('.today-grid h3 button').allTextContents(), ['待办'])
    assert.equal(await pill('待执行').locator('strong').innerText(), '8')
    await assertNoOverflow('todo-' + screen.width, selectors)
    for (const [name, filter] of emptyFilters) {
      assert.equal(await pill(name).locator('strong').innerText(), '0')
      await pill(name).click()
      await page.waitForURL(base + '/tasks?' + filter)
      await page.goto(base + '/today')
      await ready()
    }
  }

  await page.locator('.today-guide').waitFor()
  await button('快速收录').click()
  assert.ok(await page.getByLabel('粘贴链接或文字').evaluate(el => el === document.activeElement))
  await page.getByLabel('粘贴链接或文字').fill('I55-首次收录')
  await button('收录').click()
  const receipt = page.locator('.ib-capture .ib-result', { hasText: '已收录，查看记录' })
  await receipt.waitFor()
  await button('查看示例').waitFor()
  assert.ok((await page.locator('.ib-capture .ib-feedback').boundingBox()).height <= 34)
  await receipt.click()
  await button('转待办').waitFor()
  await button('关闭').click()
  await page.clock.install()
  await page.reload()
  await button('查看示例').click()
  await page.locator('.today-guide').getByRole('button', { name: '收起' }).click()
  await ready()

  const worker = await api('/auth/agents', {
    name: 'I55Bot', scopes: ['tasks:read', 'tasks:write', 'queue:claim', 'queue:report'],
    taskIds: '*', expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  })
  const claim = async title => {
    const task = await api('/tasks', { title, assigneeKind: 'agent', assigneeId: worker.id, queueEnabled: true })
    const attempt = await api('/agent/queue/claim', { taskId: task.id, workerId: 'i55-' + task.id }, 'POST', {
      Authorization: 'Bearer ' + worker.token, 'Idempotency-Key': 'i55-claim-' + task.id,
    })
    return { task, attempt }
  }
  const { task, attempt } = await claim('I55-异常')
  const db = new DatabaseSync(join(dataDir, 'pinboard.db'))
  try {
    const expired = new Date(Date.now() - 120_000).toISOString()
    db.prepare("UPDATE queue_attempts SET state='expired', failure_code='lease_expired', finished_at=?, lease_until=? WHERE id=?")
      .run(expired, expired, attempt.attemptId)
    db.prepare("UPDATE tasks SET queue_state='unknown' WHERE id=?").run(task.id)
  } finally { db.close() }
  // 不重新导航或手点刷新，推进浏览器时钟验证可见页自动同步。
  await page.clock.fastForward(30_000)
  await page.locator('.today-recovery .today-entry', { hasText: 'I55-异常' }).waitFor()
  assert.equal(await pill('执行中').locator('strong').innerText(), '0')
  await claim('I55-执行')
  const review = await api('/tasks', { title: 'I55-验收' })
  await api('/tasks/' + review.id + '/submit', { version: review.version, summary: 'Done' })

  for (const screen of screens) {
    await page.setViewportSize(screen)
    await page.locator('.content').evaluate(el => { el.scrollTop = 0 })
    // 回到前台触发同一轮询回调，手机再核对手动刷新。
    const synced = page.waitForResponse(r => r.url().includes('/api/tasks?execution=running&limit=5'))
    if (screen.width === 1280) await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    else await page.locator('.today-topbar').getByRole('button', { name: '刷新' }).click()
    assert.equal((await synced).status(), 200)
    await queue('执行中').getByText('I55-执行', { exact: true }).waitFor()
    await queue('待我验收').getByText('I55-验收', { exact: true }).waitFor()
    await ready()
    const recovery = await page.locator('.today-recovery').boundingBox()
    assert.ok(recovery.y >= 0 && recovery.y + recovery.height < screen.height && recovery.y < (await page.locator('.today-grid').boundingBox()).y)
    for (const [name, title] of [['待恢复', 'I55-异常'], ['执行中', 'I55-执行'], ['待我验收', 'I55-验收']]) {
      assert.equal(await pill(name).locator('strong').innerText(), '1')
      assert.deepEqual(await page.locator('.today-entry-title', { hasText: title }).allTextContents(), [title])
    }
    assert.deepEqual(await queue('执行中').locator('.today-entry-title').allTextContents(), ['I55-执行'])
    assert.deepEqual(await queue('待我验收').locator('.today-entry-title').allTextContents(), ['I55-验收'])
    assert.deepEqual(await page.locator('.today-grid h3 button').allTextContents(), ['待我验收', '执行中', '待办'])
    await assertNoOverflow('mixed-' + screen.width, selectors)
  }
})
console.log('PASS e2e-today-layout: #55 first fold, empty filters, guide, capture receipt and refreshed priorities')
