// e2e-note-scope.mjs — Issue #39 项目资料作用域浏览器 E2E 验收
// 覆盖：3 项目、长 Markdown + PDF 附件、单条/批量收纳与恢复、多项目共享不复制、
//       未关联阻止隐藏、最后关联移除回退、归档与删除分别显示、Ctrl+K 搜索显示所在项目、
//       409 冲突刷新重试、1280px 桌面 + 400px 窄屏无横向溢出、英文 i18n。
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { CHROME } from '../tools/chrome-path.mjs'
import { API, BASE } from './env.mjs'
import { login } from './login.mjs'

const SAMPLE_PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n%%EOF\n',
  'utf8',
)

const longMd = (title, pdfUrl) => [
  `# ${title}`,
  '',
  `PDF: [spec.pdf](${pdfUrl})`,
  '',
  ...Array.from({ length: 12 }, (_, i) => `## Section ${i + 1}\n\nSynthetic project documentation paragraph ${i + 1} for Issue #39 acceptance.\n`),
].join('\n')

const browser = await chromium.launch({ executablePath: CHROME || undefined, headless: true })
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  const page = await context.newPage()
  page.setDefaultTimeout(12000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await login(page, BASE, { pin: false })

  const api = async (path, data, method = data ? 'POST' : 'GET') => {
    const res = await page.request.fetch(API + path, { method, data })
    assert.ok(res.ok(), `${method} ${path} -> ${res.status()}`)
    return res.json()
  }
  const uploadPdf = async (name) => {
    const res = await page.request.post(`${API}/attachments?name=${encodeURIComponent(name)}`, {
      headers: { 'x-pinfolio-upload': '1' },
      data: SAMPLE_PDF,
    })
    assert.equal(res.status(), 201, `upload pdf -> ${res.status()}`)
    return res.json()
  }
  const assertNoOverflow = async (label) => {
    const bad = await page.evaluate(() => {
      const els = [document.documentElement, ...document.querySelectorAll('.page, .notes-filters, .scope-entry-bar, .scope-batch-bar, .proj-card, .proj-link-row, .modal-card')]
      return els.filter((x) => x.scrollWidth > x.clientWidth + 2).map((x) => x.className || x.tagName)
    })
    assert.deepEqual(bad, [], `Horizontal overflow at ${label}: ${bad.join(', ')}`)
  }

  // 1. 合成数据：3 项目、各 2 篇长 Markdown + PDF、1 入口便签、1 未关联便签、1 已归档、1 已删除
  const projA = await api('/projects', { name: 'NS-Alpha', description: 'Project A' })
  const projB = await api('/projects', { name: 'NS-Beta', description: 'Project B' })
  const projC = await api('/projects', { name: 'NS-Gamma', description: 'Project C' })

  const docs = []
  for (const [label, proj] of [['A', projA], ['B', projB], ['C', projC]]) {
    for (const idx of [1, 2]) {
      const pdf = await uploadPdf(`ns-${label}-${idx}.pdf`)
      const n = await api('/notes', { content: longMd(`NS_DOC_${label}_${idx}`, pdf.url) })
      await api(`/projects/${proj.id}/links`, { kind: 'note', id: n.id })
      docs.push({ ...n, pdfId: pdf.id, label: `NS_DOC_${label}_${idx}` })
    }
  }
  const noteX = docs[0]
  await api(`/projects/${projB.id}/links`, { kind: 'note', id: noteX.id })
  const noteA2 = docs[1]
  const entryNote = await api('/notes', { content: 'NS_PORTAL_ENTRY 项目总入口' })
  const unlinkedNote = await api('/notes', { content: 'NS_UNLINKED_NOTE 普通随手记' })

  const archivedNote = await api('/notes', { content: 'NS_ARCHIVED_DOC 已归档历史资料' })
  await api(`/projects/${projA.id}/links`, { kind: 'note', id: archivedNote.id })
  await api(`/notes/${archivedNote.id}`, { archived: true, version: archivedNote.version }, 'PATCH')

  const deletedNote = await api('/notes', { content: 'NS_DELETED_DOC 已删除资料' })
  await api(`/projects/${projA.id}/links`, { kind: 'note', id: deletedNote.id })
  await api(`/notes/${deletedNote.id}`, undefined, 'DELETE')

  // 2. Notes 默认视图：单条收纳 X，验证确认弹窗、隐藏、entry bar、项目资料视图
  await page.goto(BASE + '/notes')
  await page.locator(`#note-${noteX.id}`).waitFor()
  await page.locator(`#note-${entryNote.id}`).waitFor()
  await assertNoOverflow('desktop notes default')

  const cardX = page.locator(`#note-${noteX.id}`)
  await cardX.hover()
  await cardX.getByRole('button', { name: '收纳到项目（从默认便签隐藏）' }).click()
  const modal = page.locator('.modal-card')
  await modal.getByText('收纳到项目（从默认便签隐藏）').waitFor()
  await modal.getByText('不会复制、归档或删除原便签').waitFor()
  await modal.getByText(`#${projA.id} NS-Alpha`).waitFor()
  await modal.getByText(`#${projB.id} NS-Beta`).waitFor()
  await modal.getByRole('button', { name: '确认收纳到项目' }).click()
  await modal.getByText('已处理 1 条：成功 1 条，失败 0 条').waitFor()
  await modal.getByRole('button', { name: '完成' }).click()

  // X 从普通视图消失，顶部提示已收起 1 条，入口便签仍在
  await page.locator(`#note-${noteX.id}`).waitFor({ state: 'detached' })
  await page.locator(`#note-${entryNote.id}`).waitFor()
  await page.getByText('已收起 1 条项目资料').waitFor()

  // 3. 批量收纳：同时选中已关联的 A2 与未关联的 unlinkedNote，验证逐项结果
  await page.getByRole('button', { name: '批量整理' }).click()
  await page.locator(`#note-${noteA2.id} .note-select-box`).check()
  await page.locator(`#note-${unlinkedNote.id} .note-select-box`).check()
  await page.getByRole('button', { name: '批量收纳到项目' }).click()
  await modal.getByText('请先将此便签关联到至少一个活跃项目，再收纳为项目资料').waitFor()
  await modal.getByRole('button', { name: '确认批量收纳（2 条）' }).click()
  await modal.getByText('已处理 2 条：成功 1 条，失败 1 条').waitFor()
  await modal.getByText('未关联活跃项目，无法隐藏').waitFor()
  await modal.getByRole('button', { name: '完成' }).click()

  // 4. 切换到「项目资料」与「全部范围」视图：校验与「全部」胶囊不冲突且点击「全部」能回到默认普通视图
  await page.getByRole('button', { name: /^项目资料/ }).click()
  await page.locator(`#note-${noteX.id}`).waitFor()
  await page.locator(`#note-${noteA2.id}`).waitFor()
  assert.equal(await page.getByRole('button', { name: '全部', exact: true }).getAttribute('aria-pressed'), 'false')
  await page.getByRole('button', { name: '全部范围', exact: true }).click()
  await page.locator(`#note-${entryNote.id}`).waitFor()
  assert.equal(await page.getByRole('button', { name: '全部', exact: true }).getAttribute('aria-pressed'), 'false')
  await page.getByRole('button', { name: '全部', exact: true }).click()
  await page.locator(`#note-${noteX.id}`).waitFor({ state: 'detached' })
  await page.locator(`#note-${entryNote.id}`).waitFor()
  assert.equal(await page.getByRole('button', { name: '普通', exact: true }).getAttribute('aria-pressed'), 'true')
  assert.equal(await page.getByRole('button', { name: '全部', exact: true }).getAttribute('aria-pressed'), 'true')

  // 5. 409 版本冲突恢复测试：打开收纳/恢复弹窗后后台先改版本
  const noteB1 = docs[2]
  await page.getByRole('button', { name: '普通', exact: true }).click()
  await page.locator(`#note-${noteB1.id}`).waitFor()
  const cardB1 = page.locator(`#note-${noteB1.id}`)
  await cardB1.hover()
  await cardB1.getByRole('button', { name: '收纳到项目（从默认便签隐藏）' }).click()
  await modal.getByText('确认收纳到项目').waitFor()
  // Simulate concurrent update on server
  await api(`/notes/${noteB1.id}`, { content: noteB1.content + '\n\nconcurrent edit', version: noteB1.version }, 'PATCH')
  await modal.getByRole('button', { name: '确认收纳到项目' }).click()
  await modal.getByText(/版本冲突/).waitFor()
  await modal.getByRole('button', { name: '刷新最新版本并重试' }).click()
  await modal.getByRole('button', { name: '确认收纳到项目' }).click()
  await modal.getByText('已处理 1 条：成功 1 条，失败 0 条').waitFor()
  await modal.getByRole('button', { name: '完成' }).click()

  // 6. Ctrl+K 全局搜索：检索已收起的 NS_DOC_A_2，结果明确显示「项目资料」与项目名
  await page.keyboard.press('Control+k')
  const pInput = page.locator('.palette-input')
  await pInput.fill('NS_DOC_A_2')
  const hitItem = page.locator('.palette-item', { hasText: 'NS_DOC_A_2' }).first()
  await hitItem.waitFor()
  const hitText = await hitItem.innerText()
  assert.match(hitText, /项目资料/)
  assert.match(hitText, /NS-Alpha/)
  await hitItem.click()
  await modal.getByText(`便签 #${noteA2.id}`).waitFor()
  await modal.getByText('项目资料 · 已从默认便签首页收起').waitFor()
  await modal.getByRole('button', { name: '关闭' }).first().click()

  // 7. Projects 页：区分归档（只读）与已删除；X 在 A/B 均可用；解除最后活跃项目时警示并可恢复
  await page.goto(BASE + '/projects')
  await page.locator('.proj-list-item', { hasText: 'NS-Alpha' }).click()
  await page.getByText('已归档 · 只读').waitFor()
  await page.getByText('NS_ARCHIVED_DOC').waitFor()
  await page.getByText('源记录已删除').waitFor()
  await assertNoOverflow('desktop projects detail')

  const rowXInA = page.locator('.proj-link-row', { hasText: 'NS_DOC_A_1' })
  await rowXInA.getByText('项目资料').waitFor()
  // Unlink X from A (still linked to B -> no orphan alert)
  await rowXInA.getByRole('button', { name: '解除关联' }).click()
  await rowXInA.waitFor({ state: 'detached' })

  // Switch to Project B and unlink X (last active project!)
  await page.locator('.proj-list-item', { hasText: 'NS-Beta' }).click()
  const rowXInB = page.locator('.proj-link-row', { hasText: 'NS_DOC_A_1' })
  await rowXInB.waitFor()
  const dlgText = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Expected confirm dialog')), 8000)
    page.once('dialog', async (d) => {
      clearTimeout(timer)
      const msg = d.message()
      await d.accept()
      resolve(msg)
    })
    rowXInB.getByRole('button', { name: '解除关联' }).click().catch(reject)
  })
  assert.match(dlgText, /唯一的活跃项目/)
  await page.getByText(/仍为「项目资料」且当前无活跃项目/).waitFor()
  await page.locator('.scope-entry-bar').getByRole('button', { name: '恢复全局显示' }).click()
  await modal.getByRole('button', { name: '确认恢复全局显示' }).click()
  await modal.getByText('已处理 1 条：成功 1 条，失败 0 条').waitFor()
  await modal.getByRole('button', { name: '完成' }).click()

  // 8. 400px 手机窄屏零横向溢出检查（Notes 普通/项目资料 + Projects）
  await page.setViewportSize({ width: 400, height: 844 })
  await page.goto(BASE + '/notes')
  await page.locator(`#note-${noteX.id}`).waitFor()
  await assertNoOverflow('mobile 400px notes normal')
  await page.getByRole('button', { name: /^项目资料/ }).click()
  await page.locator(`#note-${noteA2.id}`).waitFor()
  await assertNoOverflow('mobile 400px notes project_only')
  await page.getByRole('button', { name: '批量整理' }).click()
  await page.locator('.scope-batch-bar').waitFor()
  await assertNoOverflow('mobile 400px notes batch bar')
  await page.goto(BASE + '/projects')
  await page.locator('.proj-list-item', { hasText: 'NS-Alpha' }).click()
  await page.getByText('已归档 · 只读').waitFor()
  await assertNoOverflow('mobile 400px projects detail')

  // 9. 英文 i18n 检查（含 NoteScopeModal 结果弹窗按钮「Done」无中文回落）
  await page.evaluate(() => localStorage.setItem('pinboard-locale', 'en'))
  await page.goto(BASE + '/notes')
  await page.getByRole('button', { name: 'Normal', exact: true }).waitFor()
  await page.getByRole('button', { name: /^Project docs/ }).waitFor()
  await page.getByRole('button', { name: 'All scopes', exact: true }).waitFor()
  await page.getByRole('button', { name: /^Project docs/ }).click()
  const enCard = page.locator(`#note-${noteA2.id}`)
  await enCard.waitFor()
  await enCard.getByRole('button', { name: 'Restore to global view' }).click()
  await modal.getByRole('button', { name: 'Confirm restore to global view' }).click()
  await modal.getByText('Processed 1: 1 succeeded, 0 failed').waitFor()
  const enDoneBtn = modal.getByRole('button', { name: 'Done', exact: true })
  await enDoneBtn.waitFor()
  assert.equal(await modal.getByText('完成', { exact: true }).count(), 0)
  await enDoneBtn.click()

  assert.deepEqual(errors, [], `Browser page errors: ${errors.join('; ')}`)
  console.log('[e2e-note-scope] ALL CHECKS PASSED (desktop + 400px + en)')
} finally {
  await browser.close()
}
