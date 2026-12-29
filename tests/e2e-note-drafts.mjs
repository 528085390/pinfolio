// 真实浏览器与隔离实例。仅拦截上传，保存、冲突和下载都经过真实接口。
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { CHROME } from '../tools/chrome-path.mjs'
import { API } from './env.mjs'
import { login } from './login.mjs'

const browser = await chromium.launch({ executablePath: CHROME })
try {
  for (const width of [1280, 390]) await check(width)
} finally {
  await browser.close()
}

async function check(width) {
  const page = await browser.newPage({ viewport: { width, height: 844 } })
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await login(page)

  // 浏览器真正刷新前必须能取消离开。其余检查也确认清空后卸下监听。
  async function stay() {
    assert.equal(await guarded(), true)
    const dialog = page.waitForEvent('dialog')
    await page.evaluate(() => { setTimeout(() => location.reload(), 0) })
    const prompt = await dialog
    await prompt.dismiss()
    assert.equal(prompt.type(), 'beforeunload')
    assert.equal(await guarded(), true)
  }
  const guarded = () => page.evaluate(() =>
    !window.dispatchEvent(new Event('beforeunload', { cancelable: true })))
  async function confirmAction(action, accept, expected) {
    const pending = page.waitForEvent('dialog')
    const result = action()
    const dialog = await pending
    const message = dialog.message()
    if (accept) await dialog.accept()
    else await dialog.dismiss()
    assert.match(message, expected)
    return result
  }
  const nav = async name => {
    await page.locator('[data-page="' + name + '"]').click()
    await page.locator('[data-page="' + name + '"].active').waitFor()
  }
  await nav('notes')
  const composer = page.locator('.page-notes .composer')
  const inline = page.locator('article.note:has(textarea)')
  const writes = []
  page.on('request', req => {
    if (/\/api\/notes(\/\d+)?$/.test(req.url()) && ['POST', 'PATCH'].includes(req.method())) writes.push(req.postDataJSON())
  })
  const fits = async root => {
    assert.deepEqual(await root.evaluate(el => [document.documentElement, el, ...el.querySelectorAll('.row, .composer-foot, .upload-item, .upload-top, .note-conflict, .note-conflict pre')]
      .filter(x => x.scrollWidth > x.clientWidth + 1).map(x => x.className || x.tagName)), [])
  }
  const marker = 'draft-' + Date.now()
  const file = n => ({ name: marker + '-' + n + '.zip', mimeType: 'application/zip',
    buffer: Buffer.from([80, 75, 3, 4, 0, 255, n, 0, 10, 13]) })
  // 同一个拦截器只接管下一次上传。反复注册 times:1 会与上一次取消请求的解绑竞争。
  let nextUpload
  await page.route(url => url.pathname === '/api/attachments', route => {
    assert.equal(route.request().method(), 'POST')
    const handle = nextUpload
    nextUpload = undefined
    return handle ? handle(route) : route.continue()
  })
  function pauseUpload() {
    const gate = Promise.withResolvers()
    const started = page.waitForRequest(r => r.url().startsWith(API + '/attachments') && r.method() === 'POST')
    nextUpload = async route => {
      const cancel = await gate.promise
      if (cancel) await route.abort()
      else await route.continue()
    }
    return { started, release: gate.resolve }
  }
  async function failUpload(root) {
    nextUpload = route => route.fulfill({ status: 503, json: { error: 'E2E upload failed' } })
    await root.locator('input[type=file]').setInputFiles(file(3))
    await root.locator('.is-error').waitFor()
    await fits(root)
  }
  async function slowUpload(root, n) {
    const before = writes.length
    const { started, release } = pauseUpload()
    await root.locator('input[type=file]').setInputFiles(file(n))
    await started
    try {
      await root.locator('.is-uploading').waitFor()
      assert.ok(await root.locator('.btn-primary').isDisabled(), '慢上传期间必须禁用保存')
      await root.getByText(/上传中，请等待/).waitFor()
      for (const key of ['Control+Enter', 'Meta+Enter']) await root.locator('textarea').press(key)
      await fits(root)
      assert.equal(writes.length, before)
      if (n === 2) {
        await nav('tasks')
        await inline.waitFor({ state: 'detached' })
        await stay()
        await nav('notes')
        await inline.locator('.is-uploading').waitFor()
        assert.ok(await inline.locator('.btn-primary').isDisabled())
      }
    } finally {
      release(false)
    }
    await root.locator('.is-done').waitFor()
  }
  const save = async (root, url, method, status) => {
    const response = page.waitForResponse(r => r.url() === url && r.request().method() === method)
    await root.locator('.btn-primary').click()
    const res = await response
    assert.equal(res.status(), status)
    return res.json()
  }
  const verify = async (url, count) => {
    const result = await (await page.request.get(url)).json()
    assert.equal(result.attachments.length, count)
    for (let i = 1; i <= count; i++) {
      const att = result.attachments.find(a => a.name === file(i).name)
      const download = await page.request.get(API + '/attachments/' + att.id)
      assert.equal(download.status(), 200)
      assert.deepEqual(await download.body(), file(i).buffer)
    }
    return result
  }
  await composer.locator('textarea').fill(marker + ' #draft ')
  await composer.locator('.chip').first().click()
  await slowUpload(composer, 1)
  const draft = await composer.locator('textarea').inputValue()
  assert.match(draft, /\/api\/attachments\/\d+/)
  await nav('tasks')
  await composer.waitFor({ state: 'detached' })
  await stay()
  assert.ok(await page.evaluate(key => !JSON.stringify([localStorage, sessionStorage]).includes(key), marker))
  await nav('notes')
  assert.equal(await composer.locator('textarea').inputValue(), draft)
  await composer.locator('.chip.active').waitFor()
  await composer.locator('.is-done').waitFor()
  const note = await save(composer, API + '/notes', 'POST', 201)
  const url = API + '/notes/' + note.id
  assert.equal((await verify(url, 1)).content, draft.trim())
  await composer.locator('.upload-item').waitFor({ state: 'detached' })
  assert.equal(await composer.locator('textarea').inputValue(), '')
  const card = page.locator('article.note').filter({ hasText: marker }).first()
  await card.locator('[aria-label="编辑"]').click()
  await inline.locator('textarea').press('Control+End')
  await slowUpload(inline, 2)
  await save(inline, url, 'PATCH', 200)
  await inline.waitFor({ state: 'detached' })
  const original = await verify(url, 2)
  assert.equal(await guarded(), false)
  console.log('PASS', width, '跨模块草稿、置顶、双编辑器慢上传拦截及附件字节回读')

  // A 在浏览器编辑，B 通过独立的 HTTP 请求抢先提交。对比后再次冲突必须重新读取。
  const changeB = async (version, content) => {
    const response = await page.request.patch(url, { data: { version, content } })
    assert.equal(response.status(), 200)
    return response.json()
  }
  const local = marker + '-local\n' + original.content
  const text = inline.locator('textarea')
  const conflict = inline.locator('.note-conflict')
  async function compare(latest, draft) {
    await conflict.waitFor()
    assert.equal(await text.inputValue(), draft)
    assert.ok(await inline.locator('.btn-primary').isDisabled())
    const count = writes.length
    await text.press('Control+Enter')
    await conflict.getByText('保留草稿并刷新').click()
    await conflict.locator('pre').waitFor()
    assert.equal(await conflict.locator('pre').textContent(), latest.content)
    await conflict.getByText('服务端新版 v' + latest.version).waitFor()
    assert.equal(await text.inputValue(), draft)
    assert.equal(writes.length, count)
    await fits(inline)
  }
  await card.locator('[aria-label="编辑"]').click()
  await text.fill(local)
  const first = await changeB(original.version, marker + '-B-' + 'x'.repeat(400))
  await save(inline, url, 'PATCH', 409)
  assert.equal(writes.at(-1).version, original.version)
  await nav('tasks')
  await nav('notes')
  await compare(first, local)
  const count = writes.length
  await confirmAction(() => text.press('Meta+Enter'), false, /替换服务端/)
  assert.equal(writes.length, count)
  const second = await changeB(first.version, marker + '-B2')
  const submit = status => confirmAction(() => save(inline, url, 'PATCH', status), true, /替换服务端/)
  await submit(409)
  assert.equal(writes.at(-1).version, first.version)
  await compare(second, local)
  const merged = local + '\n' + second.content
  await text.fill(merged)
  const saved = await submit(200)
  assert.equal(writes.at(-1).version, second.version)
  await inline.waitFor({ state: 'detached' })
  assert.equal((await verify(url, 2)).content, merged)
  await card.getByText(marker + '-local', { exact: false }).first().waitFor()
  await card.locator('[aria-label="编辑"]').click()
  await text.fill(marker + '-discard')
  const last = await changeB(saved.version, marker + '-adopt')
  await save(inline, url, 'PATCH', 409)
  await compare(last, marker + '-discard')
  const beforeAdopt = writes.length
  await confirmAction(() => conflict.getByText('采用服务端新版').click(), true, /放弃本地草稿/)
  await inline.waitFor({ state: 'detached' })
  await card.getByText(last.content).waitFor()
  assert.equal(writes.length, beforeAdopt)
  assert.equal(await guarded(), false)
  console.log('PASS', width, '409 保留、刷新对比、拒绝覆盖、再次冲突、按新版确认保存、只读采用新版')
  // 行内编辑的失败项和取消同样要确认，放弃后重新编辑只读到服务器内容。
  await card.locator('[aria-label="编辑"]').click()
  await failUpload(inline)
  await confirmAction(() => text.press('Control+Enter'), false, /放弃所有上传失败/)
  assert.equal(writes.length, beforeAdopt)
  await inline.getByText('重试', { exact: true }).click()
  await inline.locator('.is-done').waitFor()
  await confirmAction(() => text.press('Escape'), true, /7 天/)
  await inline.waitFor({ state: 'detached' })
  await card.locator('[aria-label="编辑"]').click()
  assert.equal(await text.inputValue(), last.content)
  assert.equal(await inline.locator('.upload-item').count(), 0)
  await text.press('Escape')
  await page.request.delete(url)

  // 上传异常不能静默变成纯文本保存。重试使用原 File，清空草稿后不能留下队列或离开提示。
  const body = composer.locator('textarea')
  const pick = composer.locator('input[type=file]')
  await body.fill(marker)
  await failUpload(composer)
  const beforeRetry = writes.length
  await confirmAction(() => body.press('Control+Enter'), false, /放弃所有上传失败/)
  assert.equal(writes.length, beforeRetry)
  await composer.getByText('重试', { exact: true }).click()
  await composer.locator('.is-done').waitFor()
  const retried = await body.inputValue()
  assert.ok(retried.includes(file(3).name))
  const clear = () => composer.getByText('清空草稿').click()
  await confirmAction(clear, false, /7 天/)
  assert.equal(await body.inputValue(), retried)
  await confirmAction(clear, true, /7 天/)
  await composer.locator('.upload-item').waitFor({ state: 'detached' })
  assert.equal(await body.inputValue(), '')
  assert.equal(await guarded(), false)

  const { started, release } = pauseUpload()
  await body.fill(marker)
  await pick.setInputFiles(file(4))
  await started
  try {
    await composer.getByRole('button', { name: '取消上传' }).click()
    await composer.getByText(/已取消上传.*7 天/).waitFor()
  } finally {
    release(true)
  }
  assert.equal(await body.inputValue(), marker)
  await failUpload(composer)
  await composer.getByText('移除', { exact: true }).click()
  await composer.locator('.upload-item').waitFor({ state: 'detached' })
  await failUpload(composer)
  const plain = await confirmAction(() => save(composer, API + '/notes', 'POST', 201), true, /放弃所有上传失败/)
  assert.equal(plain.content, marker)
  assert.equal(plain.attachments.length, 0)
  await composer.locator('.upload-item').waitFor({ state: 'detached' })
  await page.request.delete(API + '/notes/' + plain.id)
  assert.equal(await guarded(), false)
  console.log('PASS', width, '刷新拦截、失败重试与移除、清空确认、主动取消、确认仅保存文字')
  assert.deepEqual(errors, [])
  await page.close()
}
