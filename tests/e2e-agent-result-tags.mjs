import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { harness, scopes } from '../integrations/kettu-dispatcher/checks/fake.mjs'
import { CHROME } from '../tools/chrome-path.mjs'
import { API, BASE } from './env.mjs'
import { login } from './login.mjs'

const browser = await chromium.launch({ executablePath: CHROME })
try {
  const page = await browser.newPage({ locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(10000)
  await login(page)
  async function owner(path, data) {
    const res = await page.request.fetch(API + path, { method: data ? 'POST' : 'GET', data })
    assert.ok(res.ok(), path + ' ' + res.status())
    return res.json()
  }

  // 同组共享实例。保留已存在的数字标签、旧格式正文和项目关联，比较增量。
  const old = await owner('/notes', { content: 'Task #9001 · Attempt #9002 · old-op\n\n#9001 #历史' })
  const project = await owner('/projects', { name: 'Legacy result tags' })
  await owner('/projects/' + project.id + '/links', { kind: 'note', id: old.id })
  const legacy = async () => [await owner('/notes/' + old.id), (await owner('/projects/' + project.id)).links]
  const before = await legacy()
  const numericTags = async () => (await owner('/tags')).filter(t => /^\d+$/.test(t.name))
  const baseline = await numericTags()
  assert.ok(baseline.some(t => t.name === '9001' && t.notes > 0))
  assert.ok(!baseline.some(t => t.name === '9002'))

  // 运行仓库中的 Dispatcher，Bot 和会话只用内存替身，网络只接 runner 的隔离 API。
  const agent = await owner('/auth/agents', {
    name: 'result-tags-worker', scopes, expiresAt: new Date(Date.now() + 3600000).toISOString(),
  })
  const worker = harness(async (path, init) => {
    const response = await fetch(API + '/agent/' + path, init)
    return { status: response.status, body: await response.text() }
  }, agent.token)
  await worker.enable()
  const tasks = new Set()
  const attempts = new Set()
  const operations = new Set()
  const notes = new Set()
  let first
  for (let i = 1; i <= 20; i++) {
    const task = await owner('/tasks', {
      title: 'Agent result ' + i, assigneeKind: 'agent', assigneeId: agent.id, queueEnabled: true,
    })
    worker.status = 'running'
    await worker.wake()
    assert.equal(worker.state.status, 'accepted', worker.state.error)
    const { taskId, attemptId, operationId, externalRunId } = worker.state.active
    assert.equal(taskId, task.id)
    tasks.add(taskId)
    attempts.add(attemptId)
    operations.add(operationId)
    worker.status = 'delivered'
    await worker.wake()
    assert.equal(worker.state.status, 'in_review', worker.state.error)
    const noteId = worker.state.last.noteId
    notes.add(noteId)
    const snapshot = async () => Promise.all([
      owner('/tasks/' + taskId), owner('/tasks/' + taskId + '/attempts'), owner('/notes/' + noteId),
    ])
    const saved = await snapshot()
    if (i === 1) first = { snapshot, saved }
    const [review, history, note] = saved
    assert.equal(review.resultNote.id, noteId)
    assert.equal(review.status, 'in_review')
    assert.equal(history.attempts[0].id, attemptId)
    assert.equal(history.attempts[0].operationId, operationId)
    assert.equal(history.attempts[0].state, 'submitted')
    for (const text of [note.content, review.deliverySummary]) {
      assert.ok(text.includes('Task: ' + taskId + ' · Attempt: ' + attemptId + ' · ' + operationId))
      assert.ok(text.includes('kettu://request/' + externalRunId))
      assert.ok(text.includes('kettu://session/session-1'))
      assert.ok(text.includes('pinfolio-48-fixture'))
    }
    assert.deepEqual(note.tags, [])
    for (const [key, action] of [['claim', 'queue_claim'], ['note', 'note_create'], ['submit', 'queue_submit']]) {
      const res = await fetch(API + '/agent/operation', {
        headers: { Authorization: 'Bearer ' + agent.token, 'Idempotency-Key': operationId + ':' + key },
      })
      assert.equal(res.status, 200)
      const receipt = await res.json()
      assert.equal(receipt.state, 'committed')
      assert.equal(receipt.action, action)
      if (key === 'note') assert.equal(receipt.id, noteId)
      else {
        assert.equal(receipt.taskId, taskId)
        assert.equal(receipt.attemptId, attemptId)
        assert.equal(receipt.operationId, operationId)
        if (key === 'submit') assert.equal(receipt.resultNoteId, noteId)
      }
    }
  }
  worker.verify()
  for (const ids of [tasks, attempts, operations, notes]) assert.equal(ids.size, 20)
  assert.deepEqual(await numericTags(), baseline)
  assert.deepEqual(await legacy(), before)
  assert.deepEqual(await first.snapshot(), first.saved)
  console.log('PASS 20 results, 60 receipts, unchanged numeric tags, links and history',
    'tasks', Math.min(...tasks), '-', Math.max(...tasks), 'attempts', Math.min(...attempts), '-', Math.max(...attempts))

  const long = 'long'.repeat(20)
  await owner('/notes', { content: '#issue56Beta #issue56Alpha #issue56Top #' + long })
  const manual = await owner('/notes', { content: 'Explicit #2024 #issue56Top' })
  assert.ok((await numericTags()).some(t => t.name === '2024' && t.notes > 0))
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 800 })
    await page.goto(BASE + '/notes')
    const rail = page.locator('.notes-tag-rail')
    const search = rail.getByRole('searchbox', { name: '搜索标签' })
    const names = rail.locator('.notes-tag-name')
    await rail.getByTitle('#2024', { exact: true }).waitFor()
    const all = await names.allTextContents()
    assert.ok(all.includes('#' + long))
    assert.deepEqual(all.filter(s => /^#\d+$/.test(s)).sort(),
      (await numericTags()).filter(t => t.notes > 0).map(t => '#' + t.name).sort())
    assert.deepEqual(all.filter(s => s.startsWith('#issue56')), ['#issue56Top', '#issue56Alpha', '#issue56Beta'])
    assert.ok(await rail.evaluate(el => [document.documentElement, el, el.querySelector('.notes-tag-list')]
      .every(n => n.scrollWidth <= n.clientWidth)), 'tag rail overflow at ' + width)
    await search.fill('ISSUE56a')
    assert.deepEqual(await names.allTextContents(), ['#issue56Alpha'])
    await search.press('Escape')
    assert.equal(await search.inputValue(), '')
    await search.fill('#2024')
    assert.deepEqual(await names.allTextContents(), ['#2024'])
    await rail.getByRole('button', { name: '新标签' }).waitFor()
    const chip = rail.getByTitle('#2024', { exact: true })
    if (width === 1280) {
      await search.press('Tab')
      assert.ok(await chip.evaluate(el => el === document.activeElement))
      await page.keyboard.press('Enter')
    } else await chip.click()
    await rail.locator('.chip.active').waitFor()
    await page.locator('#note-' + manual.id).waitFor()
    await page.locator('article.note:not(#note-' + manual.id + ')').first().waitFor({ state: 'detached' })
    assert.equal(await page.locator('article.note').count(), 1)
    console.log('PASS tag ordering, search, #2024 filter and no overflow at ' + width + 'px')
  }
} finally {
  await browser.close()
}
