import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { BASE } from './env.mjs'
import { CHROME } from '../tools/chrome-path.mjs'
import { login } from './login.mjs'

const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
  0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54,
  0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00,
  0x18, 0xdd, 0x8d, 0xb0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
  0xae, 0x42, 0x60, 0x82,
])

const dir = mkdtempSync(join(tmpdir(), 'e2e-smart-inbox-'))
const pngFile = join(dir, 'shot.png')
const mdFile = join(dir, 'notes.md')
writeFileSync(pngFile, PNG)
writeFileSync(mdFile, '# Smart Inbox Spec\nTODO deadline 2026-12-30\n')

const browser = await chromium.launch({ executablePath: CHROME })
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(12000)
  const consoleErrors = []
  page.on('pageerror', err => consoleErrors.push(err.message))
  await login(page)

  // Seed 2 items for batch test + capture 1 item with PNG + MD attachments
  await page.locator('.nav-item', { hasText: '收件箱' }).click()
  const box = page.getByLabel('粘贴链接或文字')
  const titleInput = page.getByLabel('标题（可选）')
  const btn = name => page.getByRole('button', { name, exact: true })

  // Capture item 1 with PNG & MD files attached
  const t1 = 'SmartAttach-' + Date.now()
  await box.fill('https://github.com/528085390/pinfolio\nReview smart inbox PR')
  await titleInput.fill(t1)
  const fileInput = page.locator('.ib-capture input[type="file"]')
  await fileInput.setInputFiles([pngFile, mdFile])
  await page.locator('.ib-upload-tray').getByText('shot.png').waitFor()
  await page.locator('.ib-upload-tray').getByText('notes.md').waitFor()
  await btn('收录').click()
  await page.getByText('全部收录').waitFor()

  // Capture item 2 for batch enrichment
  const t2 = 'SmartBatch-' + Date.now()
  await box.fill('Follow up on Postgres 17 migration checklist')
  await titleInput.fill(t2)
  await btn('收录').click()
  await page.getByText('已收录，查看记录').waitFor()

  // Batch select both items & run batch rule enrichment
  await page.getByLabel('选择 ' + t1).check()
  await page.getByLabel('选择 ' + t2).check()
  await page.locator('.ib-batch-bar').getByText('已选 2/24 条').waitFor()
  await page.getByRole('button', { name: /批量生成建议/ }).click()
  await page.locator('.ib-batch-bar').getByText(/已提交 2 条规则建议任务/).waitFor()

  // Open item 1 detail & verify staging attachments, rule suggestion badge, review banner & excerpts
  await page.locator('.ib-row', { hasText: t1 }).click()
  const dialog = page.getByRole('dialog')
  await dialog.locator('.ib-atts').getByText('shot.png').waitFor()
  await dialog.locator('.ib-atts').getByText('notes.md').waitFor()
  await dialog.locator('.ib-atts').getByText('暂存中').first().waitFor()
  await dialog.locator('.ib-enrich').getByText('规则建议').waitFor()
  await dialog.locator('.ib-enrich-warn').getByText('需要人工复核').waitFor()

  // Apply selected suggestion fields (title/summary/tags)
  await dialog.getByRole('button', { name: /应用所选建议/ }).click()
  await dialog.getByText(/已应用 1 次建议/).waitFor()

  // Verify 390px narrow mobile layout has zero horizontal overflow across themes
  await page.setViewportSize({ width: 390, height: 844 })
  for (const [theme, style] of [['light', 'paper'], ['dark', 'paper'], ['dark', 'glass']]) {
    await page.evaluate(v => Object.assign(document.documentElement.dataset, v), { theme, style })
    for (const el of [dialog, page.locator('.ib-page')]) {
      assert.ok(await el.evaluate(n => n.scrollWidth <= n.clientWidth + 1), `Overflow in ${theme}/${style}`)
    }
  }

  // Convert to note (atomically committing staging attachments) then test Issue #34 persistent linked tasks
  await dialog.getByRole('button', { name: '保留为便签', exact: true }).click()
  await dialog.getByRole('button', { name: '确认转为便签', exact: true }).click()
  await dialog.getByRole('button', { name: /打开便签/ }).waitFor()
  await dialog.locator('.ib-atts').getByText('已入库').first().waitFor()
  // Simulate lost response on default linked task creation -> retry uses exact same stable business key
  const followKeys = []
  await page.route('**/api/tasks', async route => {
    if (route.request().method() !== 'POST') return route.continue()
    const body = route.request().postDataJSON()
    if (body?.sourceKind === 'note') {
      followKeys.push(route.request().headers()['idempotency-key'])
      if (followKeys.length === 1) {
        assert.equal((await route.fetch()).status(), 201)
        await route.abort()
        return
      }
    }
    return route.continue()
  })
  await dialog.getByRole('button', { name: /创建关联任务/ }).click()
  await dialog.getByRole('button', { name: '用原键重试' }).waitFor()
  await dialog.getByRole('button', { name: '用原键重试' }).click()
  await dialog.locator('.ib-linked-tasks').getByRole('button', { name: /打开任务/ }).waitFor()
  await dialog.locator('.ib-linked-tasks').getByText('默认跟进').waitFor()
  assert.ok(followKeys.length >= 2 && followKeys[0] === followKeys[1], 'Follow-up retry must reuse stable key')
  await page.unroute('**/api/tasks')

  // Close & reopen detail: persistent echo MUST survive (no duplicate creation button)
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  await page.locator('.nav-item[data-page="notes"]').click()
  await page.locator('.nav-item[data-page="inbox"]').click()
  await page.getByLabel('整理状态').selectOption('converted')
  await page.locator('.ib-row', { hasText: /Approved|SmartAttach|github/i }).first().click()
  await dialog.locator('.ib-linked-tasks').getByRole('button', { name: /打开任务/ }).waitFor()
  await dialog.locator('.ib-linked-tasks').getByText('关联任务 (1)').waitFor()
  assert.equal(await dialog.getByRole('button', { name: /创建关联任务/ }).count(), 0)

  // Explicit "新建其他关联任务" succeeds and shows both tasks (total=2)
  await dialog.getByRole('button', { name: /新建其他关联任务/ }).click()
  await dialog.getByLabel('任务标题').fill('Follow-up extra check')
  await dialog.getByLabel('任务说明（可选）').fill('Verify converted note attachments')
  await dialog.getByRole('button', { name: /确认创建/ }).click()
  await dialog.locator('.ib-linked-tasks').getByText('关联任务 (2)').waitFor()
  await dialog.locator('.ib-linked-tasks').getByText('Follow-up extra check').waitFor()
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })

  // Issue #32 regression: delay first and last upload, switch modules, open detail, verify disabled actions & byte-exact readback
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.getByLabel('整理状态').selectOption('pending')
  const f1Bytes = Buffer.from('First delayed inbox attachment 2026!')
  const f2Bytes = Buffer.from('Last delayed inbox attachment 2026!!')
  const f1Path = join(dir, 'first-delayed.txt')
  const f2Path = join(dir, 'last-delayed.txt')
  writeFileSync(f1Path, f1Bytes)
  writeFileSync(f2Path, f2Bytes)

  let releaseFirst, releaseLast
  const firstHeld = new Promise(r => { releaseFirst = r })
  const lastHeld = new Promise(r => { releaseLast = r })
  let uploadHit = 0
  let failedOnce = false
  await page.route('**/api/inbox/*/attachments/upload*', async route => {
    uploadHit++
    const url = route.request().url()
    if (url.includes('first-delayed.txt') && !failedOnce) {
      await firstHeld
      failedOnce = true
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Simulated failure' }) })
      return
    }
    if (url.includes('last-delayed.txt')) {
      await lastHeld
    }
    await route.continue()
  })

  const slowTitle = 'SlowUpload-' + Date.now()
  await box.fill('Slow upload guard test body')
  await titleInput.fill(slowTitle)
  await fileInput.setInputFiles([f1Path, f2Path])
  await btn('收录').click()

  // Must show "文字已保存，正在上传 0/2" (NOT "全部收录"!)
  await page.locator('.ib-capture').getByText(/文字已保存，正在上传 0\/2/).waitFor()
  const capIdText = await page.locator('.ib-capture .ib-result').textContent()
  const slowItemId = Number(/#(\d+)/.exec(capIdText || '')?.[1])
  assert.ok(slowItemId > 0)

  // Open detail while upload is 0%: actions MUST be disabled
  await page.locator('.ib-capture .ib-result').click()
  await dialog.getByText(slowTitle, { exact: true }).waitFor()
  assert.ok(await dialog.getByRole('button', { name: '保留为便签', exact: true }).isDisabled())
  assert.ok(await dialog.getByRole('button', { name: '转待办', exact: true }).isDisabled())
  assert.ok(await dialog.getByRole('button', { name: '忽略', exact: true }).isDisabled())
  await dialog.getByText(/附件上传中/).waitFor()

  // Verify backend also rejects both convert modes (note/task) with 409 uploads_pending
  for (const kind of ['note', 'task']) {
    const status = await page.evaluate(async ({ id, targetKind }) => {
      const r = await fetch(`/api/inbox/${id}/convert`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ version: 1, targetKind }),
      })
      return { status: r.status, body: await r.json() }
    }, { id: slowItemId, targetKind: kind })
    assert.equal(status.status, 409)
    assert.equal(status.body.code, 'uploads_pending')
  }

  // Close detail, switch to Notes, then Home (TodayPage QuickCapture): shared queue state MUST remain visible!
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  await page.locator('.nav-item[data-page="notes"]').click()
  await page.locator('.nav-item[data-page="today"]').click()
  await page.locator('.ib-capture').getByText(/文字已保存，正在上传 0\/2/).waitFor()

  // Release first upload as simulated 500 failure -> banner shows "部分文件失败" while second is held
  releaseFirst()
  await page.locator('.ib-capture').getByText(/部分文件失败/).waitFor()
  // Release last upload
  releaseLast()
  await page.locator('.ib-capture .ib-upload-row.is-done').first().waitFor().catch(() => {})
  // Wait until second finishes (tray keeps failed first file visible!)
  await page.waitForFunction(() => document.body.innerText.includes('first-delayed.txt') && document.body.innerText.includes('1/2'))
  // Retry first failed file -> should succeed and banner becomes "全部收录"!
  await page.locator('.ib-capture').getByRole('button', { name: '重试', exact: true }).click()
  await page.locator('.ib-capture').getByText(/全部收录/).waitFor()
  await page.unroute('**/api/inbox/*/attachments/upload*')

  // Open detail from Inbox, convert to note, and verify exact bytes of BOTH attachments from target note
  await page.locator('.nav-item[data-page="inbox"]').click()
  await page.locator('.ib-row', { hasText: slowTitle }).click()
  await dialog.locator('.ib-atts').getByText('first-delayed.txt').waitFor()
  await dialog.locator('.ib-atts').getByText('last-delayed.txt').waitFor()
  assert.equal(await dialog.getByRole('button', { name: '保留为便签', exact: true }).isDisabled(), false)
  await dialog.getByRole('button', { name: '保留为便签', exact: true }).click()
  await dialog.getByRole('button', { name: '确认转为便签', exact: true }).click()
  const openNoteBtn = dialog.getByRole('button', { name: /打开便签/ })
  await openNoteBtn.waitFor()
  const targetNoteId = Number(/#(\d+)/.exec((await openNoteBtn.textContent()) || '')?.[1])
  assert.ok(targetNoteId > 0)

  const verified = await page.evaluate(async noteId => {
    const note = await (await fetch(`/api/notes/${noteId}`)).json()
    const files = []
    for (const a of note.attachments) {
      const text = await (await fetch(`/api/attachments/${a.id}`)).text()
      files.push({ name: a.name, text })
    }
    return files
  }, targetNoteId)
  assert.equal(verified.length, 2)
  assert.equal(verified.find(f => f.name === 'first-delayed.txt')?.text, f1Bytes.toString())
  assert.equal(verified.find(f => f.name === 'last-delayed.txt')?.text, f2Bytes.toString())

  // Narrow screen (390px) check for linked tasks panel
  await page.setViewportSize({ width: 390, height: 844 })
  assert.ok(await dialog.evaluate(n => n.scrollWidth <= n.clientWidth + 1), 'Overflow on 390px detail with linked tasks')
  assert.ok(uploadHit >= 2)

  assert.equal(consoleErrors.length, 0, 'Unexpected page errors: ' + consoleErrors.join('; '))
  console.log('PASS e2e-inbox-smart: #28 smart inbox + #32 slow/failed upload guard & byte-exact recovery + #34 persistent linked tasks')
} finally {
  await browser.close()
  rmSync(dir, { recursive: true, force: true })
}
