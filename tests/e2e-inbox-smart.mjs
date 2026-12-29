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
  await page.getByText('已收录，查看记录').waitFor()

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

  // Convert to note (atomically committing staging attachments) then create linked task
  await dialog.getByRole('button', { name: '保留为便签', exact: true }).click()
  await dialog.getByRole('button', { name: '确认转为便签', exact: true }).click()
  await dialog.getByRole('button', { name: /打开便签/ }).waitFor()
  await dialog.locator('.ib-atts').getByText('已入库').first().waitFor()
  await dialog.getByRole('button', { name: /创建关联任务/ }).click()
  await dialog.getByRole('button', { name: /打开任务/ }).waitFor()

  assert.equal(consoleErrors.length, 0, 'Unexpected page errors: ' + consoleErrors.join('; '))
  console.log('PASS e2e-inbox-smart: desktop + 390px capture, attachments, batch rule suggestions, apply, atomic convert & linked task')
} finally {
  await browser.close()
  rmSync(dir, { recursive: true, force: true })
}
