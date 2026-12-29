import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { CHROME } from '../tools/chrome-path.mjs'
import { BASE } from './env.mjs'
import { login } from './login.mjs'

const browser = await chromium.launch({ executablePath: CHROME })
try {
  const page = await browser.newPage({ locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(9000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await login(page, BASE, { pin: false })
  const api = async (path, data, method = data ? 'POST' : 'GET') => {
    const res = await page.request.fetch(BASE + '/api/' + path, { method, data })
    assert.ok(res.ok(), method + ' ' + path + ' ' + res.status())
    return res.json()
  }
  const prefix = 'Queue-' + Date.now()
  const submit = async (label, payload) => {
    const task = await api('tasks', { title: prefix + label })
    return api('tasks/' + task.id + '/submit', { version: task.version, ...payload })
  }
  const note = await api('notes', { content: prefix })
  const archived = await submit('-archived', { resultNoteId: note.id })
  await api('notes/' + note.id, { archived: true }, 'PATCH')
  const available = await submit('-available', { resultNoteId: (await api('notes', { content: prefix + '-live' })).id })
  const summary = await submit('-summary', { summary: 'Delivered' })
  const conflict = await submit('-conflict', { summary: 'Stale' })
  const card = task => page.locator('.collab-grid section').first().locator('.collab-item', { hasText: '#' + task.id + ' ·' })
  const approve = task => card(task).getByRole('button', { name: '通过验收' })
  const dialogs = [], posts = []
  let confirm = false
  page.on('dialog', async dialog => {
    dialogs.push(dialog.message())
    await (confirm ? dialog.accept() : dialog.dismiss())
  })
  page.on('request', req => {
    if (req.method() === 'POST' && req.url().endsWith('/approve')) posts.push(new URL(req.url()).pathname)
  })
  await page.goto(BASE + '/collab')
  await card(archived).getByText(/成果便签不可用/).waitFor()
  await approve(archived).click()
  assert.deepEqual(dialogs, ['成果便签不可用，仍然验收？'])
  assert.equal((await api('tasks/' + archived.id)).status, 'in_review')
  assert.deepEqual(posts, [])
  confirm = true
  for (const task of [archived, available, summary]) {
    await approve(task).click()
    await card(task).waitFor({ state: 'detached' })
    assert.equal((await api('tasks/' + task.id)).status, 'done')
  }
  assert.deepEqual(dialogs, Array(2).fill('成果便签不可用，仍然验收？'))
  assert.deepEqual(posts, [archived, available, summary].map(task => '/api/tasks/' + task.id + '/approve'))
  await api('tasks/' + conflict.id + '/reject', { version: conflict.version, reason: 'Revise' })
  const response = page.waitForResponse(r => r.url().endsWith('/tasks/' + conflict.id + '/approve'))
  await approve(conflict).click()
  assert.equal((await response).status(), 409)
  await page.getByText('操作冲突，请刷新后重试。').waitFor()
  assert.equal((await api('tasks/' + conflict.id)).status, 'doing')
  assert.deepEqual(errors, [])
  console.log('PASS collab approval cancellation, override, live note, summary and stale version')
} finally {
  await browser.close()
}
