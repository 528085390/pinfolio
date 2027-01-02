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
      const els = [document.documentElement, ...document.querySelectorAll('.page, .notes-filters, .scope-entry-bar, .scope-batch-bar, .scope-batch-notice, .proj-card, .proj-link-row, .modal, .modal-card')]
      const out = els.filter((x) => x.scrollWidth > x.clientWidth + 2).map((x) => x.className || x.tagName)
      const card = document.querySelector('.modal-card')
      if (card && card.getBoundingClientRect().right > window.innerWidth + 2) out.push('modal-card-offscreen')
      return out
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
  // 未命名便签在项目详情/选择器一律显示安全标题「无标题」，不再把正文首行当标题
  await page.locator('.proj-link-row', { hasText: '已归档 · 只读' }).getByText('无标题').waitFor()
  assert.equal(await page.getByText('NS_ARCHIVED_DOC').count(), 0)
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

  // 10. Issue #45 回归：切回中文，验证跨筛选清空与提示、失效项调和、8KB/10 份长文回执截断、
  //     混合结果失败置顶 + 409 刷新重试、1280px & 390px 高度/溢出、以及同筛选跨分页多选。
  await page.evaluate(() => localStorage.setItem('pinboard-locale', 'zh'))
  await page.setViewportSize({ width: 1280, height: 860 })

  const makeLong8kMd = (heading, tag, extra = '') => [
    `# ${heading}`,
    '',
    tag ? `#${tag}` : '',
    '',
    extra,
    ...Array.from({ length: 85 }, (_, i) => `## Long Section ${i + 1}\n\n${'Synthetic 8KB body text for Issue #45 verification. '.repeat(2)}\n`),
  ].filter(Boolean).join('\n')

  const proj45 = await api('/projects', { name: 'NS45-Proj', description: 'Issue #45 verification' })
  const note45A = await api('/notes', { content: makeLong8kMd('NS45_ALPHA_HEADING ' + 'A'.repeat(90), 'ns45a') })
  const note45B = await api('/notes', { content: makeLong8kMd('NS45_BETA_HEADING ' + 'B'.repeat(90), 'ns45b') })
  await api(`/projects/${proj45.id}/links`, { kind: 'note', id: note45A.id })
  await api(`/projects/${proj45.id}/links`, { kind: 'note', id: note45B.id })
  assert.ok(note45A.content.length > 8000, `expected >8KB note, got ${note45A.content.length}`)

  // 捕获 POST /api/notes/scope-batch 请求体以断言工具栏/弹窗/请求/回执四者数量一致
  const batchPayloads = []
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().endsWith('/api/notes/scope-batch')) {
      try { batchPayloads.push(req.postDataJSON()) } catch { /* ignore */ }
    }
  })

  await page.goto(BASE + '/notes')
  await page.locator(`#note-${note45A.id}`).waitFor()
  await page.locator(`#note-${note45B.id}`).waitFor()

  // 10a. 标签筛选：选 A → 切标签隐藏 A（清空+提示+按钮禁用）→ 选 B → 确认仅 1 条（B）
  await page.getByRole('button', { name: '批量整理' }).click()
  const batchBar = page.locator('.scope-batch-bar')
  const moveBatchBtn = batchBar.getByRole('button', { name: '批量收纳到项目' })
  const restoreBatchBtn = batchBar.getByRole('button', { name: '批量恢复全局显示' })
  await page.locator(`#note-${note45A.id} .note-select-box`).check()
  await batchBar.getByText('已选择 1 条').waitFor()
  assert.equal(await moveBatchBtn.isDisabled(), false)

  // 点击未变更的「普通」胶囊不应误清空选择
  await page.getByRole('button', { name: '普通', exact: true }).click()
  await batchBar.getByText('已选择 1 条').waitFor()

  // 切到 #ns45b 隐藏 A
  await page.locator('.notes-tag-rail').getByRole('button', { name: /^#ns45b/ }).click()
  await page.locator(`#note-${note45A.id}`).waitFor({ state: 'detached' })
  await page.locator(`#note-${note45B.id}`).waitFor()
  await batchBar.getByText('已选择 0 条').waitFor()
  await page.locator('.scope-batch-notice').getByText(new RegExp(`筛选条件已改变，已清空原选择的 1 条便签.*#${note45A.id}`)).waitFor()
  assert.equal(await moveBatchBtn.isDisabled(), true)
  assert.equal(await restoreBatchBtn.isDisabled(), true)

  // 勾选 B 并提交：断言工具栏=1、确认=1、请求=1(B)、回执=1，且 A 仍为 normal
  await page.locator(`#note-${note45B.id} .note-select-box`).check()
  await batchBar.getByText('已选择 1 条').waitFor()
  const payloadsBeforeTag = batchPayloads.length
  await moveBatchBtn.click()
  await modal.getByRole('button', { name: '确认收纳到项目' }).waitFor()
  assert.equal(await modal.locator('.scope-item-list li').count(), 1)
  await modal.getByRole('button', { name: '确认收纳到项目' }).click()
  await modal.getByText('已处理 1 条：成功 1 条，失败 0 条').waitFor()
  assert.equal(batchPayloads.length, payloadsBeforeTag + 1)
  assert.deepEqual(batchPayloads.at(-1).items.map((x) => x.id), [note45B.id])
  // 校验 8KB 长文标题截断与行高稳定（绝非 8137 字符 / 1600px 行高）
  const singleTitleText = await modal.locator('.scope-item-title-text').innerText()
  assert.ok(singleTitleText.length <= 75, `Expected truncated title <= 75 chars, got ${singleTitleText.length}`)
  assert.ok(!singleTitleText.includes('Long Section'), 'Body text must not leak into receipt title')
  const singleRowBox = await modal.locator('.scope-item-list li').first().boundingBox()
  assert.ok(singleRowBox && singleRowBox.height < 90, `Expected compact row height < 90px, got ${singleRowBox?.height}`)
  await modal.getByRole('button', { name: '完成' }).click()
  assert.equal((await api(`/notes/${note45A.id}`)).scope, 'normal')
  assert.equal((await api(`/notes/${note45B.id}`)).scope, 'project_only')

  // 恢复 B 以便继续测试搜索/完成/置顶筛选
  await api(`/notes/${note45B.id}`, { scope: 'normal', version: (await api(`/notes/${note45B.id}`)).version }, 'PATCH')

  // 10b. 搜索筛选：清空标签 → 选 A → 搜索 B 隐藏 A（清空+提示）→ 选 B → 确认仅 1 条（B）
  await page.locator('.notes-tag-rail').getByRole('button', { name: /^#ns45b/ }).click()
  await page.locator(`#note-${note45A.id}`).waitFor()
  await page.locator(`#note-${note45A.id} .note-select-box`).check()
  await batchBar.getByText('已选择 1 条').waitFor()
  await page.getByPlaceholder('搜索便签').fill('NS45_BETA_HEADING')
  await page.locator(`#note-${note45A.id}`).waitFor({ state: 'detached' })
  await page.locator(`#note-${note45B.id}`).waitFor()
  await batchBar.getByText('已选择 0 条').waitFor()
  await page.locator('.scope-batch-notice').getByText(new RegExp(`已清空原选择的 1 条便签.*#${note45A.id}`)).waitFor()
  assert.equal(await moveBatchBtn.isDisabled(), true)
  await page.getByRole('button', { name: '清空搜索' }).click()
  await page.locator(`#note-${note45A.id}`).waitFor()

  // 10c. 完成筛选：选 A → 切「未完成」清空+提示 → 再选 A → 标 A 为已完成 → 刷新后失效调和提示
  await page.locator(`#note-${note45A.id} .note-select-box`).check()
  await batchBar.getByText('已选择 1 条').waitFor()
  await page.getByRole('button', { name: '未完成', exact: true }).click()
  await batchBar.getByText('已选择 0 条').waitFor()
  await page.locator('.scope-batch-notice').getByText(new RegExp(`已清空原选择的 1 条便签.*#${note45A.id}`)).waitFor()
  await page.locator(`#note-${note45A.id} .note-select-box`).check()
  await page.locator(`#note-${note45A.id} .note-check`).click()
  await page.locator(`#note-${note45A.id}`).waitFor({ state: 'detached' })
  await batchBar.getByText('已选择 0 条').waitFor()
  await page.locator('.scope-batch-notice').getByText(new RegExp(`已移除 1 条失效或不在当前列表的选择.*#${note45A.id}`)).waitFor()
  await page.getByRole('button', { name: '未完成', exact: true }).click()
  await page.getByRole('button', { name: '未完成', exact: true, pressed: false }).waitFor()
  // 共享库（如 ci 分组）前序用例会写入 >500 条未完成便签；列表按 done ASC 排序，
  // 标为已完成后的 note45A 会落到第 1 页（500 条）之外。切到其唯一标签 #ns45a 在不限完成态下回读并核验已完成状态。
  await page.locator('.notes-tag-rail').getByRole('button', { name: /^#ns45a/ }).click()
  await page.locator(`#note-${note45A.id}`).waitFor()
  assert.match((await page.locator(`#note-${note45A.id}`).getAttribute('class')) || '', /\bdone\b/)
  await api(`/notes/${note45A.id}`, { done: false, version: (await api(`/notes/${note45A.id}`)).version }, 'PATCH')

  // 10d. 置顶筛选：选 A → 切「置顶」清空+提示 → 选已置顶 B → 取消置顶 B → 失效调和提示
  await api(`/notes/${note45B.id}`, { pinned: true, version: (await api(`/notes/${note45B.id}`)).version }, 'PATCH')
  await page.locator('.notes-filters').getByRole('button', { name: '全部', exact: true }).click()
  await page.locator(`#note-${note45A.id}`).waitFor()
  await page.locator(`#note-${note45A.id} .note-select-box`).check()
  await batchBar.getByText('已选择 1 条').waitFor()
  await page.locator('.notes-filters').getByRole('button', { name: '置顶', exact: true }).click()
  await batchBar.getByText('已选择 0 条').waitFor()
  await page.locator('.scope-batch-notice').getByText(new RegExp(`已清空原选择的 1 条便签.*#${note45A.id}`)).waitFor()
  await page.locator(`#note-${note45B.id} .note-select-box`).check()
  await page.locator(`#note-${note45B.id}`).getByRole('button', { name: '取消置顶' }).click()
  await page.locator(`#note-${note45B.id}`).waitFor({ state: 'detached' })
  await batchBar.getByText('已选择 0 条').waitFor()
  await page.locator('.scope-batch-notice').getByText(new RegExp(`已移除 1 条失效或不在当前列表的选择.*#${note45B.id}`)).waitFor()
  await page.locator('.notes-filters').getByRole('button', { name: '全部', exact: true }).click()
  await page.locator(`#note-${note45A.id}`).waitFor()

  // 10e. 并发归档/删除后批量操作：归档先触发 409 版本冲突 → 刷新后显示已归档并禁用提交 → 关闭后移除失效选择并独立提示
  const note45Stale = await api('/notes', { content: '# NS45_STALE_DOC\n\nwill be archived concurrently' })
  await api(`/projects/${proj45.id}/links`, { kind: 'note', id: note45Stale.id })
  await page.goto(BASE + '/notes')
  await page.locator(`#note-${note45Stale.id}`).waitFor()
  await page.getByRole('button', { name: '批量整理' }).click()
  await page.locator(`#note-${note45Stale.id} .note-select-box`).check()
  await api(`/notes/${note45Stale.id}`, { archived: true, version: note45Stale.version }, 'PATCH')
  await moveBatchBtn.click()
  await modal.getByRole('button', { name: '确认收纳到项目' }).click()
  await modal.getByText('已处理 1 条：成功 0 条，失败 1 条').waitFor()
  await modal.getByText(/版本冲突/).waitFor()
  await modal.getByRole('button', { name: '刷新最新版本并重试' }).click()
  await modal.getByText('已归档便签不能设为项目资料').waitFor()
  assert.equal(await modal.getByRole('button', { name: '确认收纳到项目' }).isDisabled(), true)
  await modal.getByRole('button', { name: '取消' }).click()
  await batchBar.getByText('已选择 0 条').waitFor()
  await page.locator('.scope-batch-notice').getByText(new RegExp(`已移除 1 条失效或不在当前列表的选择.*#${note45Stale.id}`)).waitFor()

  // 并发删除后批量操作：直接返回 not_found 并独立移除失效选择
  const note45Deleted = await api('/notes', { content: '# NS45_DELETED_DOC\n\nwill be deleted concurrently' })
  await api(`/projects/${proj45.id}/links`, { kind: 'note', id: note45Deleted.id })
  await page.goto(BASE + '/notes')
  await page.locator(`#note-${note45Deleted.id}`).waitFor()
  await page.getByRole('button', { name: '批量整理' }).click()
  await page.locator(`#note-${note45Deleted.id} .note-select-box`).check()
  await api(`/notes/${note45Deleted.id}`, undefined, 'DELETE')
  await moveBatchBtn.click()
  await modal.getByRole('button', { name: '确认收纳到项目' }).click()
  await modal.getByText('已处理 1 条：成功 0 条，失败 1 条').waitFor()
  await modal.getByText('便签不存在或已删除').waitFor()
  await modal.getByRole('button', { name: '完成' }).click()
  await batchBar.getByText('已选择 0 条').waitFor()
  await page.locator('.scope-batch-notice').getByText(new RegExp(`已移除 1 条失效或不在当前列表的选择.*#${note45Deleted.id}`)).waitFor()

  // 10f. 十份 8KB 长文混合批量收纳（8 成功 + 1 未关联失败 + 1 409 冲突）→ 桌面 1280px & 窄屏 390px 核验
  const tenLinked = []
  for (let i = 1; i <= 9; i++) {
    const n = await api('/notes', { content: makeLong8kMd(`NS45_TEN_${i}_TITLE ` + 'X'.repeat(80), 'ns45ten') })
    await api(`/projects/${proj45.id}/links`, { kind: 'note', id: n.id })
    tenLinked.push(n)
  }
  const tenUnlinked = await api('/notes', { content: makeLong8kMd('NS45_TEN_10_UNLINKED ' + 'U'.repeat(80), 'ns45ten') })
  const tenAll = [...tenLinked, tenUnlinked]

  await page.goto(BASE + '/notes')
  await page.locator('.notes-tag-rail').getByRole('button', { name: /^#ns45ten/ }).click()
  for (const n of tenAll) await page.locator(`#note-${n.id}`).waitFor()
  await page.getByRole('button', { name: '批量整理' }).click()
  for (const n of tenAll) await page.locator(`#note-${n.id} .note-select-box`).check()
  await batchBar.getByText('已选择 10 条').waitFor()

  // 打开确认弹窗后模拟第 9 条 409 冲突
  const payloadsBeforeTen = batchPayloads.length
  await moveBatchBtn.click()
  await modal.getByRole('button', { name: '确认批量收纳（10 条）' }).waitFor()
  assert.equal(await modal.locator('.scope-item-list li').count(), 10)
  const conflictTarget = tenLinked[8]
  await api(`/notes/${conflictTarget.id}`, { content: conflictTarget.content + '\n\nconcurrent edit 45', version: conflictTarget.version }, 'PATCH')
  await modal.getByRole('button', { name: '确认批量收纳（10 条）' }).click()
  await modal.getByText('已处理 10 条：成功 8 条，失败 2 条').waitFor()
  await modal.getByText('失败项已置顶').waitFor()
  assert.equal(batchPayloads.length, payloadsBeforeTen + 1)
  assert.equal(batchPayloads.at(-1).items.length, 10)

  // 前两条必须是失败项，且所有行高有稳定上限、标题截断不展开全文
  const firstTwoClasses = await modal.locator('.scope-item-list li').evaluateAll((els) => els.slice(0, 2).map((e) => e.className))
  assert.ok(firstTwoClasses.every((c) => c.includes('is-fail')), `Expected failures sorted first, got ${firstTwoClasses.join(', ')}`)

  const checkModalCompactRows = async (label) => {
    const metrics = await modal.locator('.scope-item-list li').evaluateAll((els) =>
      els.map((li) => ({
        h: Math.round(li.getBoundingClientRect().height),
        titleLen: (li.querySelector('.scope-item-title-text')?.textContent || '').length,
        hasBody: (li.textContent || '').includes('Long Section'),
      })),
    )
    assert.equal(metrics.length, 10, `${label}: expected 10 rows`)
    for (const m of metrics) {
      assert.ok(m.titleLen > 0 && m.titleLen <= 75, `${label}: unexpected titleLen ${m.titleLen}`)
      assert.equal(m.hasBody, false, `${label}: body text leaked into modal`)
      assert.ok(m.h < 95, `${label}: row height too tall (${m.h}px)`)
    }
    await assertNoOverflow(label)
  }
  await checkModalCompactRows('desktop 1280px 10-long receipt')

  // 390px 窄屏核对 10 份长文回执无溢出且行高稳定
  await page.setViewportSize({ width: 390, height: 844 })
  await checkModalCompactRows('mobile 390px 10-long receipt')

  // 409 刷新重试仅携带剩余未成功的 2 条，标题仍为截断摘要
  await modal.getByRole('button', { name: '刷新最新版本并重试' }).click()
  await modal.getByRole('button', { name: '确认批量收纳（2 条）' }).waitFor()
  const retryTitles = await modal.locator('.scope-item-title-text').allInnerTexts()
  assert.equal(retryTitles.length, 2)
  for (const rt of retryTitles) assert.ok(rt.length <= 75 && !rt.includes('Long Section'))
  const payloadsBeforeRetry = batchPayloads.length
  await modal.getByRole('button', { name: '确认批量收纳（2 条）' }).click()
  await modal.getByText('已处理 2 条：成功 1 条，失败 1 条').waitFor()
  assert.equal(batchPayloads.length, payloadsBeforeRetry + 1)
  assert.deepEqual(
    batchPayloads.at(-1).items.map((x) => x.id).sort((a, b) => a - b),
    [conflictTarget.id, tenUnlinked.id].sort((a, b) => a - b),
  )
  await modal.getByRole('button', { name: '完成' }).click()

  // 恢复回执同样验证短标题与 390px 紧凑行高（切到项目资料视图）
  await page.getByRole('button', { name: /^项目资料/ }).click()
  for (const n of tenLinked) await page.locator(`#note-${n.id}`).waitFor()
  for (const n of tenLinked.slice(0, 2)) await page.locator(`#note-${n.id} .note-select-box`).check()
  await batchBar.getByText('已选择 2 条').waitFor()
  await restoreBatchBtn.click()
  await modal.getByRole('button', { name: '确认批量恢复（2 条）' }).click()
  await modal.getByText('已处理 2 条：成功 2 条，失败 0 条').waitFor()
  const restoreTitleTexts = await modal.locator('.scope-item-title-text').allInnerTexts()
  for (const rt of restoreTitleTexts) assert.ok(rt.length <= 75 && !rt.includes('Long Section'))
  await assertNoOverflow('mobile 390px restore receipt')
  await modal.getByRole('button', { name: '完成' }).click()

  // 10g. 同筛选跨分页多选（505 条合成便签）：首页选 1 条 → 加载更多 → 再选第 2 页 1 条 → 工具栏/弹窗/请求/回执均为 2
  await page.setViewportSize({ width: 1280, height: 860 })
  const bulkProject = await api('/projects', { name: 'NS45-Page', description: 'Cross-page selection' })
  const oldestPageNote = await api('/notes', { content: '# NS45_PAGE2_OLDEST\n\npage 2 target' })
  await api(`/projects/${bulkProject.id}/links`, { kind: 'note', id: oldestPageNote.id })
  const fillerIds = []
  for (let i = 0; i < 501; i++) {
    const fn = await api('/notes', { content: `NS45_FILLER_${i}` })
    fillerIds.push(fn.id)
  }
  const newestPageNote = await api('/notes', { content: '# NS45_PAGE1_NEWEST\n\npage 1 target' })
  await api(`/projects/${bulkProject.id}/links`, { kind: 'note', id: newestPageNote.id })

  await page.goto(BASE + '/notes')
  await page.locator(`#note-${newestPageNote.id}`).waitFor()
  assert.equal(await page.locator(`#note-${oldestPageNote.id}`).count(), 0)
  await page.getByRole('button', { name: '批量整理' }).click()
  await page.locator(`#note-${newestPageNote.id} .note-select-box`).check()
  await batchBar.getByText('已选择 1 条').waitFor()

  await page.getByRole('button', { name: /加载更多/ }).click()
  await page.locator(`#note-${oldestPageNote.id}`).waitFor()
  await batchBar.getByText('已选择 1 条').waitFor()
  await page.locator(`#note-${oldestPageNote.id} .note-select-box`).check()
  await batchBar.getByText('已选择 2 条').waitFor()

  const payloadsBeforePage = batchPayloads.length
  await moveBatchBtn.click()
  await modal.getByRole('button', { name: '确认批量收纳（2 条）' }).waitFor()
  assert.equal(await modal.locator('.scope-item-list li').count(), 2)
  await modal.getByRole('button', { name: '确认批量收纳（2 条）' }).click()
  await modal.getByText('已处理 2 条：成功 2 条，失败 0 条').waitFor()
  assert.equal(batchPayloads.length, payloadsBeforePage + 1)
  assert.deepEqual(
    batchPayloads.at(-1).items.map((x) => x.id).sort((a, b) => a - b),
    [oldestPageNote.id, newestPageNote.id].sort((a, b) => a - b),
  )
  await modal.getByRole('button', { name: '完成' }).click()

  assert.deepEqual(errors, [], `Browser page errors: ${errors.join('; ')}`)
  console.log('[e2e-note-scope] ALL CHECKS PASSED (desktop + 390px/400px + en + Issue #45)')
} finally {
  await browser.close()
}
