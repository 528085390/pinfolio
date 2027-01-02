// e2e-note-open.mjs — Issue #36 从全局搜索、保存视图、项目关系、收件箱转换打开便签直接操作/定位验收
// 覆盖：505 条填充便签（超出默认 500 分页）+ 最旧目标便签、Ctrl+K / 保存视图 / 项目关系 / 收件箱跳转、
//       直接编辑同 ID 保存回读、保存后视图刷新与匹配/不匹配反馈、返回保持 .content 滚动位置、
//       一键定位原卡片（不改筛选）、归档只读与恢复、慢上传拦截与字节回读、409 冲突恢复、
//       已有草稿保护、404 错误提示、1280px 与 390px 布局及可见入口、英文 i18n。
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { CHROME } from '../tools/chrome-path.mjs'
import { API, BASE } from './env.mjs'
import { login } from './login.mjs'

const browser = await chromium.launch({ executablePath: CHROME || undefined, headless: true })
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  const page = await context.newPage()
  page.setDefaultTimeout(10000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await login(page, BASE, { pin: false })

  const api = async (path, data, method = data ? 'POST' : 'GET') => {
    const res = await page.request.fetch(API + path, { method, data })
    assert.ok(res.ok(), `${method} ${path} -> ${res.status()}`)
    return res.json()
  }
  const confirmAction = async (action, accept, expected) => {
    const pending = page.waitForEvent('dialog')
    const result = action()
    const dialog = await pending
    const msg = dialog.message()
    if (accept) await dialog.accept()
    else await dialog.dismiss()
    assert.match(msg, expected)
    return result
  }
  const checkNoOverflow = async (root, label) => {
    const bad = await root.evaluate((el) => [document.documentElement, el, ...el.querySelectorAll('.note-modal, .note-modal-foot, .note-head, .note-actions, .row, .note-conflict, .note-conflict pre, .upload-item, .upload-top')]
      .filter((x) => x.scrollWidth > x.clientWidth + 1)
      .map((x) => x.className || x.tagName))
    assert.deepEqual(bad, [], `Horizontal overflow in ${label}: ${bad.join(', ')}`)
  }
  const assertActionsVisible = async (modal, label) => {
    const op = await modal.locator('.note-actions').evaluate((el) => Number(getComputedStyle(el).opacity))
    assert.ok(op > 0.9, `Expected .note-actions visible in ${label}, got opacity=${op}`)
  }

  // 1. 合成数据：1 条最旧目标便签 + 30 条滚动视图便签 + 480 条填充便签（共 511 条 > 默认 500 页大小）
  const uniqueKey = 'QA-old-notebook-unique-2026'
  const scrollKey = 'SV-SCROLL-NOTE-'
  const oldest = await api('/notes', { content: `${uniqueKey} 初始研究内容` })
  for (let i = 0; i < 30; i += 10) {
    await Promise.all(Array.from({ length: 10 }, (_, j) =>
      api('/notes', { content: `${scrollKey}${String(i + j).padStart(2, '0')} 滚动定位测试` })))
  }
  for (let i = 0; i < 480; i += 24) {
    await Promise.all(Array.from({ length: 24 }, (_, j) =>
      api('/notes', { content: `QA-fill-note-${i + j}` })))
  }
  const draftAnchor = await api('/notes', { content: 'QA-draft-anchor-note 保护草稿测试' })
  const project = await api('/projects', { name: 'QA-note-open-proj' })
  await api(`/projects/${project.id}/links`, { kind: 'note', id: oldest.id })

  const viewRes = await api('/views', {
    name: '研究便签视图',
    resourceKind: 'note',
    filter: { q: uniqueKey, archived: '0' },
    sort: 'newest',
  })
  const scrollView = await api('/views', {
    name: '滚动便签视图',
    resourceKind: 'note',
    filter: { q: scrollKey, archived: '0' },
    sort: 'newest',
  })
  const archivedView = await api('/views', {
    name: '归档便签视图',
    resourceKind: 'note',
    filter: { q: uniqueKey, archived: '1' },
    sort: 'newest',
  })
  console.log('[e2e-note-open] seeded 512 notes, oldest id =', oldest.id)

  const modal = page.locator('.modal-card')
  const openPalette = async (q) => {
    await page.keyboard.press('Control+k')
    const input = page.locator('.palette-input')
    await input.waitFor()
    await input.fill(q)
  }

  // 2. 从任务页按 Ctrl+K 搜索最旧一条（超出 500 分页）并直接编辑同 ID 保存回读
  await page.goto(BASE + '/tasks')
  await page.locator('.tasks-page').waitFor()
  await page.locator('.topbar-search-btn').waitFor()
  await openPalette(uniqueKey)
  await page.locator('.palette-item', { hasText: uniqueKey }).click()
  await modal.getByText('便签 #' + oldest.id, { exact: true }).waitFor()
  await assertActionsVisible(modal, 'desktop Ctrl+K modal')
  for (const label of ['复制正文', '置顶', '编辑', '归档', '定位原卡片', '关闭']) {
    await modal.getByRole('button', { name: label, exact: true }).first().waitFor()
  }
  await modal.locator('.note-modal-foot').getByRole('button', { name: '编辑', exact: true }).click()
  const updated1 = `${uniqueKey} 经CtrlK直接编辑`
  await modal.locator('textarea').fill(updated1)
  const patch1 = page.waitForResponse((r) => r.url().endsWith('/api/notes/' + oldest.id) && r.request().method() === 'PATCH')
  await modal.getByRole('button', { name: '保存', exact: true }).click()
  assert.equal((await patch1).status(), 200)
  await modal.locator('textarea').waitFor({ state: 'detached' })
  await modal.getByText(updated1).waitFor()
  assert.equal((await api('/notes/' + oldest.id)).content, updated1)
  await modal.getByRole('button', { name: '关闭', exact: true }).last().click()
  await modal.waitFor({ state: 'detached' })
  console.log('PASS desktop Ctrl+K oldest note direct edit/save/readback')

  // 3. 保存视图打开最旧便签、匹配刷新、一键「定位原卡片」（不改变筛选）
  await page.goto(BASE + '/notes')
  await page.locator('.page-notes').waitFor()
  await page.locator('.filters .chip', { hasText: '未完成' }).click()
  await page.locator('.sv-chip[title="研究便签视图"]').click()
  await page.locator('.sv-result-row', { hasText: uniqueKey }).click()
  await modal.getByText('便签 #' + oldest.id, { exact: true }).waitFor()
  await modal.locator('.note-modal-foot').getByRole('button', { name: '编辑', exact: true }).click()
  const updated2 = `${uniqueKey} 经保存视图编辑`
  await modal.locator('textarea').fill(updated2)
  await modal.getByRole('button', { name: '保存', exact: true }).click()
  await modal.locator('[role="status"]', { hasText: '已保存，符合当前视图筛选条件' }).waitFor()
  await page.locator('.sv-results [role="status"]', { hasText: '已保存，符合当前视图筛选条件' }).waitFor()
  await modal.getByRole('button', { name: '定位原卡片', exact: true }).click()
  await modal.waitFor({ state: 'detached' })
  const located = page.locator('#note-' + oldest.id)
  await located.waitFor()
  await page.locator('.note-focused-wrap').getByText('定位的便签').waitFor()
  await located.getByText(updated2).waitFor()
  assert.equal(await page.locator('.filters .chip.active', { hasText: '未完成' }).count(), 1, '定位原卡片不能改变已有筛选')
  await page.locator('.note-focused-wrap').getByRole('button', { name: '取消定位' }).click()
  console.log('PASS desktop saved view edit match feedback + locate oldest note without changing filter')

  // 4. 保存视图返回保持 .content 滚动位置 + 编辑后不匹配显式反馈
  // 延迟一次 results 响应，确保 .empty 加载态先完成渲染，再核验结果列表不会复用 .empty 的瞬态布局
  await page.route((u) => u.pathname === `/api/views/${scrollView.id}/results`, async (route) => {
    await new Promise((res) => setTimeout(res, 80))
    await route.continue()
  }, { times: 1 })
  await page.locator('.sv-chip[title="滚动便签视图"]').click()
  await page.locator('.sv-results-head', { hasText: '共 30 条' }).waitFor()
  const listStyle = await page.locator('.sv-result-list').evaluate((el) => {
    const cs = getComputedStyle(el)
    return { paddingTop: cs.paddingTop, paddingBottom: cs.paddingBottom, marginTop: cs.marginTop }
  })
  assert.deepEqual(listStyle, { paddingTop: '0px', paddingBottom: '0px', marginTop: '0px' },
    'Result list must not reuse .empty padding/margin styles')
  const rowToOpen = page.locator('.sv-result-row').nth(14)
  await rowToOpen.scrollIntoViewIfNeeded()
  const scrollTarget = await page.evaluate(() => document.querySelector('.content').scrollTop)
  assert.ok(scrollTarget > 100, `Expected .content to scroll, got ${scrollTarget}`)
  await rowToOpen.click()
  await modal.waitFor()
  await modal.getByRole('button', { name: '关闭', exact: true }).last().click()
  await modal.waitFor({ state: 'detached' })
  const scrollAfterClose = await page.evaluate(() => document.querySelector('.content').scrollTop)
  assert.equal(scrollAfterClose, scrollTarget, 'Closing modal without saving must preserve .content scrollTop')

  await page.locator('.sv-result-row', { hasText: `${scrollKey}29` }).click()
  const scrollNoteId = Number(/#(\d+)/.exec((await modal.locator('.modal-head').textContent()) || '')?.[1])
  assert.ok(scrollNoteId > 0)
  await modal.locator('.note-modal-foot').getByRole('button', { name: '编辑', exact: true }).click()
  await modal.locator('textarea').fill('REMOVED-FROM-SCROLL-VIEW 变更不再匹配')
  await modal.getByRole('button', { name: '保存', exact: true }).click()
  await modal.locator('.sv-banner.is-warn[role="status"]', { hasText: '已保存但不在当前视图' }).waitFor()
  await page.locator('.sv-results .sv-banner.is-warn[role="status"]', { hasText: '已保存但不在当前视图' }).waitFor()
  await modal.getByRole('button', { name: '关闭', exact: true }).last().click()
  await modal.waitFor({ state: 'detached' })
  assert.equal(await page.locator('.sv-result-row', { hasText: `${scrollKey}29` }).count(), 0)
  console.log('PASS desktop saved view scroll preserved + mismatch feedback on edit')

  // 5. 项目关系跳转直接编辑/置顶/完成
  await page.goto(BASE + '/projects')
  await page.locator('.projects-page').waitFor()
  await page.locator('.proj-list-item', { hasText: 'QA-note-open-proj' }).first().click()
  await page.locator('.proj-head', { hasText: 'QA-note-open-proj' }).waitFor()
  // 未命名便签在项目详情使用安全标题「无标题」，正文摘要不再作为标题
  await page.locator('button.proj-link-title', { hasText: '无标题' }).first().click()
  await modal.getByText('便签 #' + oldest.id, { exact: true }).waitFor()
  await modal.getByRole('button', { name: '置顶', exact: true }).click()
  await modal.getByRole('button', { name: '取消置顶', exact: true }).waitFor()
  await modal.getByRole('button', { name: '标记为已完成', exact: true }).click()
  await modal.locator('.done-pill').waitFor()
  assert.equal((await api('/notes/' + oldest.id)).pinned, true)
  assert.equal((await api('/notes/' + oldest.id)).done, true)
  await modal.getByRole('button', { name: '关闭', exact: true }).last().click()
  await modal.waitFor({ state: 'detached' })
  console.log('PASS project relations jump pin/done on same ID')

  // 6. 收件箱转换后「打开便签」直接编辑同 ID
  await page.goto(BASE + '/inbox')
  await page.locator('.ib-page').waitFor()
  await page.getByLabel('粘贴链接或文字').fill('QA-inbox-convert-2026 待转换内容')
  await page.getByRole('button', { name: '收录', exact: true }).click()
  await page.getByText('已收录，查看记录').waitFor()
  await page.locator('.ib-row', { hasText: 'QA-inbox-convert-2026' }).click()
  const inboxDialog = page.getByRole('dialog')
  await inboxDialog.getByRole('button', { name: '保留为便签', exact: true }).click()
  await inboxDialog.getByRole('button', { name: '确认转为便签', exact: true }).click()
  const openBtn = inboxDialog.getByRole('button', { name: /打开便签/ })
  await openBtn.waitFor()
  const convertedId = Number(/#(\d+)/.exec((await openBtn.textContent()) || '')?.[1])
  await openBtn.click()
  await modal.getByText('便签 #' + convertedId, { exact: true }).waitFor()
  await modal.locator('.note-modal-foot').getByRole('button', { name: '编辑', exact: true }).click()
  await modal.locator('textarea').fill('QA-inbox-convert-2026 转换后直接编辑')
  await modal.getByRole('button', { name: '保存', exact: true }).click()
  await modal.getByText('QA-inbox-convert-2026 转换后直接编辑').waitFor()
  assert.equal((await api('/notes/' + convertedId)).content, 'QA-inbox-convert-2026 转换后直接编辑')
  await modal.getByRole('button', { name: '关闭', exact: true }).last().click()
  await modal.waitFor({ state: 'detached' })
  console.log('PASS inbox convert jump direct edit/save/readback')

  // 7. 归档只读与恢复路径
  await openPalette(uniqueKey)
  await page.locator('.palette-item', { hasText: uniqueKey }).click()
  await modal.getByText('便签 #' + oldest.id, { exact: true }).waitFor()
  await modal.getByRole('button', { name: '归档', exact: true }).click()
  await modal.locator('.note-modal-status', { hasText: '已归档 · 只读' }).waitFor()
  assert.equal(await modal.getByRole('button', { name: '编辑', exact: true }).count(), 0)
  assert.equal(await modal.getByRole('button', { name: '置顶', exact: true }).count(), 0)
  assert.equal(await modal.getByRole('button', { name: '取消置顶', exact: true }).count(), 0)
  assert.equal(await modal.getByRole('button', { name: '标记为已完成', exact: true }).count(), 0)
  assert.equal(await modal.getByRole('button', { name: '标记为未完成', exact: true }).count(), 0)
  await modal.getByRole('button', { name: '复制正文', exact: true }).waitFor()
  await modal.getByRole('button', { name: '恢复', exact: true }).waitFor()
  await modal.getByRole('button', { name: '永久删除', exact: true }).waitFor()
  await modal.getByRole('button', { name: '关闭', exact: true }).last().click()
  await modal.waitFor({ state: 'detached' })

  await page.locator('.sv-chip[title="归档便签视图"]').click()
  await page.locator('.sv-result-row', { hasText: uniqueKey }).click()
  await modal.locator('.note-modal-status', { hasText: '已归档 · 只读' }).waitFor()
  await modal.getByRole('button', { name: '恢复', exact: true }).click()
  await modal.locator('.note-modal-status').waitFor({ state: 'detached' })
  await modal.locator('.note-modal-foot').getByRole('button', { name: '编辑', exact: true }).waitFor()
  await page.locator('.sv-results [role="status"]', { hasText: '已保存但不在当前视图' }).waitFor()
  await modal.getByRole('button', { name: '关闭', exact: true }).last().click()
  await modal.waitFor({ state: 'detached' })
  assert.equal((await api('/notes/' + oldest.id)).archived, false)
  console.log('PASS archived note read-only and restore back to editable')

  // 8. 弹窗内慢上传保护 + 字节回读 + 409 冲突恢复
  const payload = Buffer.from([80, 75, 3, 4, 1, 2, 3, 4, 9, 8])
  const fname = 'modal-guard.zip'
  let releaseUpload
  const uploadStarted = Promise.withResolvers()
  await page.route((u) => u.pathname === '/api/attachments', async (route) => {
    uploadStarted.resolve()
    await new Promise((res) => { releaseUpload = res })
    await route.continue()
  }, { times: 1 })

  await openPalette(uniqueKey)
  await page.locator('.palette-item', { hasText: uniqueKey }).click()
  await modal.locator('.note-modal-foot').getByRole('button', { name: '编辑', exact: true }).click()
  await modal.locator('textarea').press('Control+End')
  await modal.locator('input[type=file]').setInputFiles({ name: fname, mimeType: 'application/zip', buffer: payload })
  await uploadStarted.promise
  try {
    await modal.locator('.is-uploading').waitFor()
    assert.ok(await modal.getByRole('button', { name: '保存', exact: true }).isDisabled(), '慢上传期间必须禁用保存')
    await modal.locator('textarea').press('Control+Enter')
  } finally {
    releaseUpload()
  }
  await modal.locator('.is-done').waitFor()
  await modal.getByRole('button', { name: '保存', exact: true }).click()
  await modal.locator('textarea').waitFor({ state: 'detached' })
  const withAtt = await api('/notes/' + oldest.id)
  const att = withAtt.attachments.find((a) => a.name === fname)
  assert.ok(att, 'Attachment must be linked after modal save')
  const dl = await page.request.get(API + '/attachments/' + att.id)
  assert.equal(dl.status(), 200)
  assert.deepEqual(await dl.body(), payload)

  // 409 冲突恢复
  await modal.locator('.note-modal-foot').getByRole('button', { name: '编辑', exact: true }).click()
  const draft409 = `${uniqueKey} 本地冲突草稿`
  await modal.locator('textarea').fill(draft409)
  const remote = await api('/notes/' + oldest.id, { version: withAtt.version, content: `${uniqueKey} 并发服务端新版` }, 'PATCH')
  await modal.getByRole('button', { name: '保存', exact: true }).click()
  const conflict = modal.locator('.note-conflict')
  await conflict.waitFor()
  assert.equal(await modal.locator('textarea').inputValue(), draft409)
  await conflict.getByText('保留草稿并刷新').click()
  await conflict.locator('pre', { hasText: remote.content }).waitFor()
  await confirmAction(() => modal.getByRole('button', { name: '确认保存草稿', exact: true }).click(), true, /替换服务端/)
  await modal.locator('textarea').waitFor({ state: 'detached' })
  assert.equal((await api('/notes/' + oldest.id)).content, draft409)
  await modal.getByRole('button', { name: '关闭', exact: true }).last().click()
  await modal.waitFor({ state: 'detached' })
  console.log('PASS modal slow upload guard, byte-exact readback, and 409 conflict recovery')

  // 9. 已有草稿保护：编辑 A 未保存，Ctrl+K 打开 B 点编辑并取消确认，不能覆盖 A 的草稿
  await page.locator('.sv-chip').getByText('默认列表').click()
  const anchorCard = page.locator('#note-' + draftAnchor.id)
  await anchorCard.waitFor()
  await anchorCard.getByRole('button', { name: '编辑', exact: true }).click()
  await anchorCard.locator('textarea').fill('QA-draft-anchor-note 未保存草稿不能丢')
  await openPalette(uniqueKey)
  await page.locator('.palette-item', { hasText: uniqueKey }).click()
  await modal.getByText('便签 #' + oldest.id, { exact: true }).waitFor()
  await confirmAction(() => modal.locator('.note-modal-foot').getByRole('button', { name: '编辑', exact: true }).click(), false, /放弃草稿/)
  assert.equal(await modal.locator('textarea').count(), 0)
  await modal.getByRole('button', { name: '关闭', exact: true }).last().click()
  await modal.waitFor({ state: 'detached' })
  assert.equal(await anchorCard.locator('textarea').inputValue(), 'QA-draft-anchor-note 未保存草稿不能丢')
  await confirmAction(() => anchorCard.getByRole('button', { name: '取消', exact: true }).click(), true, /放弃草稿/)
  // 弹窗内有未保存草稿时点「定位原卡片」须触发确认，取消则保留弹窗与草稿，确认则关闭并定位
  await openPalette(uniqueKey)
  await page.locator('.palette-item', { hasText: uniqueKey }).click()
  await modal.locator('.note-modal-foot').getByRole('button', { name: '编辑', exact: true }).click()
  await modal.locator('textarea').fill(`${uniqueKey} 定位确认草稿`)
  await confirmAction(() => modal.getByRole('button', { name: '定位原卡片', exact: true }).click(), false, /放弃草稿/)
  assert.equal(await modal.locator('textarea').inputValue(), `${uniqueKey} 定位确认草稿`)
  await confirmAction(() => modal.getByRole('button', { name: '定位原卡片', exact: true }).click(), true, /放弃草稿/)
  await modal.waitFor({ state: 'detached' })
  await page.locator('#note-' + oldest.id).waitFor()
  console.log('PASS existing draft protected from silent overwrite and locate confirm')

  // 10. 404 不存在错误处理
  await page.route((u) => u.pathname === '/api/notes/' + oldest.id, (route) =>
    route.fulfill({ status: 404, json: { error: '便签不存在' } }), { times: 1 })
  await openPalette(uniqueKey)
  await page.locator('.palette-item', { hasText: uniqueKey }).click()
  await modal.locator('[role="alert"]', { hasText: '便签不存在' }).waitFor()
  await modal.getByRole('button', { name: '重试', exact: true }).waitFor()
  assert.equal(await modal.getByRole('button', { name: '编辑', exact: true }).count(), 0)
  await modal.getByRole('button', { name: '重试', exact: true }).click()
  await modal.getByText(draft409).waitFor()
  await modal.getByRole('button', { name: '关闭', exact: true }).last().click()
  await modal.waitFor({ state: 'detached' })
  console.log('PASS 404 error state with retry and no edit controls')

  // 11. 390px 窄屏可见入口、编辑保存、定位及无水平溢出
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(BASE + '/notes')
  await page.locator('.page-notes').waitFor()
  await openPalette(uniqueKey)
  await page.locator('.palette-item', { hasText: uniqueKey }).click()
  await modal.getByText('便签 #' + oldest.id, { exact: true }).waitFor()
  await assertActionsVisible(modal, '390px modal')
  await checkNoOverflow(modal, '390px modal read')
  await modal.locator('.note-modal-foot').getByRole('button', { name: '编辑', exact: true }).click()
  await checkNoOverflow(modal, '390px modal edit')
  const mobileUpdated = `${uniqueKey} 390px编辑回读`
  await modal.locator('textarea').fill(mobileUpdated)
  await modal.getByRole('button', { name: '保存', exact: true }).click()
  await modal.getByText(mobileUpdated).waitFor()
  assert.equal((await api('/notes/' + oldest.id)).content, mobileUpdated)
  await modal.getByRole('button', { name: '定位原卡片', exact: true }).click()
  await modal.waitFor({ state: 'detached' })
  const mobileLocated = page.locator('#note-' + oldest.id)
  await mobileLocated.getByText(mobileUpdated).waitFor()
  await checkNoOverflow(mobileLocated, '390px located card')
  console.log('PASS 390px visible actions, edit/save/readback, locate, zero overflow')

  // 12. 英文 i18n 核验
  const enPage = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'en-US', reducedMotion: 'reduce' })
  enPage.setDefaultTimeout(10000)
  await login(enPage, BASE, { pin: false })
  await enPage.goto(BASE + '/notes')
  await enPage.locator('.page-notes').waitFor()
  await enPage.keyboard.press('Control+k')
  await enPage.locator('.palette-input').fill(uniqueKey)
  await enPage.locator('.palette-item', { hasText: uniqueKey }).click()
  const enModal = enPage.locator('.modal-card')
  await enModal.getByRole('button', { name: 'Locate in list', exact: true }).waitFor()
  await enModal.locator('.note-modal-foot').getByRole('button', { name: 'Edit', exact: true }).waitFor()
  await enModal.getByRole('button', { name: 'Archive', exact: true }).click()
  await enModal.locator('.note-modal-status', { hasText: 'Archived · read-only' }).waitFor()
  await enModal.getByRole('button', { name: 'Restore', exact: true }).click()
  await enModal.locator('.note-modal-status').waitFor({ state: 'detached' })
  await enModal.getByRole('button', { name: 'Close', exact: true }).last().click()
  await enPage.locator('.sv-chip[title="研究便签视图"]').click()
  await enPage.locator('.sv-result-row', { hasText: uniqueKey }).click()
  await enModal.locator('.note-modal-foot').getByRole('button', { name: 'Edit', exact: true }).click()
  await enModal.locator('textarea').fill('EN-mismatch-after-save')
  await enModal.getByRole('button', { name: 'Save', exact: true }).click()
  await enModal.locator('[role="status"]', { hasText: 'Saved, but outside the current view.' }).waitFor()
  await enPage.locator('.sv-results [role="status"]', { hasText: 'Saved, but outside the current view.' }).waitFor()
  await enPage.close()
  console.log('PASS en-US i18n labels and mismatch feedback')

  // 清理视图（隔离实例跑完即删，这里仅确认无 pageerror）
  for (const v of [viewRes, scrollView, archivedView]) {
    await api(`/views/${v.id}?version=${v.version}`, undefined, 'DELETE').catch(() => {})
  }
  assert.deepEqual(errors, [], 'Unexpected page errors: ' + errors.join('; '))
  console.log('[e2e-note-open] ALL PASSED')
} finally {
  await browser.close()
}
