// e2e-issue635-p2.mjs — Pinfolio #635 P2-1 / P2-2 / P2-3 验收
// P2-1 统计缓存：批量/单条/部分失败/跨页，乐观更新 + 权威刷新 + 旧响应不覆盖新值。
// P2-2 标签计数：普通/项目资料/全部范围的匹配数与全局并列，空结果不误导，标签不被改写。
// P2-3 敏感信息最小化：未命名/含秘密链接便签在卡片、选择器、搜索、授权选择器只显示安全标题与脱敏摘要，点击查看原文。
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { CHROME } from '../tools/chrome-path.mjs'
import { BASE } from './env.mjs'
import { login } from './login.mjs'

const SHOT_DIR = process.env.QA_SCREENSHOT_DIR || ''
const browser = await chromium.launch({ executablePath: CHROME })
try {
  const page = await browser.newPage({ locale: 'zh-CN', reducedMotion: 'reduce', viewport: { width: 1280, height: 860 } })
  page.setDefaultTimeout(12000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await login(page, BASE, { pin: false })
  const raw = (path, opts = {}) => page.request.fetch(BASE + '/api' + path, opts)
  const api = async (path, data, method) => {
    const res = await raw(path, {
      method: method ?? (data === undefined ? 'GET' : 'POST'),
      headers: { 'Content-Type': 'application/json' },
      data: data === undefined ? undefined : JSON.stringify(data),
    })
    assert.ok(res.ok(), `${method ?? (data === undefined ? 'GET' : 'POST')} ${path} -> ${res.status()} ${await res.text()}`)
    return res.json()
  }
  const fits = async (label) => {
    const bad = await page.evaluate(() => {
      const nodes = [document.documentElement, ...document.querySelectorAll('.page, .notes-filters, .notes-tag-rail, .note, .proj-link-row, .modal-card')]
      return nodes.filter((n) => n.scrollWidth > n.clientWidth + 2 || n.getBoundingClientRect().right > innerWidth + 2)
        .map((n) => n.className || n.tagName)
    })
    assert.deepEqual(bad, [], `overflow at ${label}: ${bad.join(', ')}`)
  }
  const shot = async (name) => {
    if (!SHOT_DIR) return
    const { mkdirSync } = await import('node:fs')
    const { join } = await import('node:path')
    mkdirSync(SHOT_DIR, { recursive: true })
    await page.screenshot({ path: join(SHOT_DIR, name.replace(/\.png$/, '.jpg')), type: 'jpeg', quality: 82, fullPage: false })
  }
  const modal = page.locator('.modal-card')
  const projectChip = () => page.getByRole('button', { name: /^项目资料/ })
  const chipCount = async () => (await projectChip().innerText()).replace(/^项目资料\s*/, '').trim()
  const key = 'P2-' + Date.now()

  // ================= P2-1：统计缓存与 query invalidation =================
  const proj = await api('/projects', { name: key + '-stats' })
  const makeProjectDoc = async (label) => {
    const n = await api('/notes', { content: `# ${label}\n\n合成项目资料 ${key}` })
    await api(`/projects/${proj.id}/links`, { kind: 'note', id: n.id })
    await api(`/notes/${n.id}`, { scope: 'project_only', version: n.version }, 'PATCH')
    return n
  }
  const makeLinkedNormal = async (label) => {
    const n = await api('/notes', { content: `# ${label}\n\n待收纳 ${key}` })
    await api(`/projects/${proj.id}/links`, { kind: 'note', id: n.id })
    return n
  }
  for (let i = 0; i < 13; i++) await makeProjectDoc(`BaseDoc${i}-${key}`)
  const normals = []
  for (let i = 0; i < 4; i++) normals.push(await makeLinkedNormal(`Norm${i}-${key}`))

  const baseProjectOnly = (await api('/stats')).notesProjectOnly
  await page.goto(BASE + '/notes')
  await page.locator('#note-' + normals[0].id).waitFor()
  assert.equal(await chipCount(), String(baseProjectOnly))

  // 延迟 /api/stats：批量成功后应先用结果乐观更新，再被权威快照确认
  let holdNextStats = false
  let heldReady = Promise.withResolvers()
  let heldRelease = Promise.withResolvers()
  await page.route('**/api/stats', async (route) => {
    if (!holdNextStats) return route.continue()
    holdNextStats = false
    const res = await route.fetch()
    heldReady.resolve()
    await heldRelease.promise
    await route.fulfill({ response: res })
  })
  holdNextStats = true
  await page.getByRole('button', { name: '批量整理' }).click()
  for (const n of normals.slice(0, 2)) await page.locator(`#note-${n.id} .note-select-box`).check()
  await page.getByRole('button', { name: '批量收纳到项目' }).click()
  await modal.getByRole('button', { name: '确认批量收纳（2 条）' }).click()
  await modal.getByText('已处理 2 条：成功 2 条，失败 0 条').waitFor()
  await heldReady.promise
  // 权威统计尚未返回（被挂起），可见计数已经同步为 15
  assert.equal(await chipCount(), String(baseProjectOnly + 2))
  assert.match(await page.locator('.scope-entry-bar').innerText(), new RegExp(`已收起 ${baseProjectOnly + 2} 条项目资料`))
  heldRelease.resolve()
  await page.waitForTimeout(300)
  assert.equal(await chipCount(), String(baseProjectOnly + 2))
  assert.equal((await api('/stats')).notesProjectOnly, baseProjectOnly + 2)
  await modal.getByRole('button', { name: '完成' }).click()
  assert.equal(await chipCount(), String(baseProjectOnly + 2))

  // 第二批 8 条（含 1 条未关联导致部分失败）→ 仍同步为 23
  const batch8 = []
  for (let i = 0; i < 7; i++) batch8.push(await makeLinkedNormal(`More${i}-${key}`))
  const unlinked = await api('/notes', { content: `# Unlinked-${key}\n\n未关联项目，应失败` })
  const all8 = [...batch8, unlinked]
  await page.reload()
  await page.locator('#note-' + all8[0].id).waitFor()
  assert.equal(await chipCount(), String(baseProjectOnly + 2), 'reload reads fresh authoritative stats')
  await page.getByRole('button', { name: '批量整理' }).click()
  for (const n of all8) await page.locator(`#note-${n.id} .note-select-box`).check()
  await page.getByRole('button', { name: '批量收纳到项目' }).click()
  await modal.getByRole('button', { name: '确认批量收纳（8 条）' }).click()
  await modal.getByText('已处理 8 条：成功 7 条，失败 1 条').waitFor()
  await modal.getByRole('button', { name: '完成' }).click()
  await page.waitForTimeout(400)
  assert.equal(await chipCount(), String(baseProjectOnly + 9), 'only successful items count: +7')
  assert.equal((await api('/stats')).notesProjectOnly, baseProjectOnly + 9)

  // 旧统计响应迟到不能覆盖新值
  const norm3 = normals[2]
  const tmp = await api('/notes', { content: `# TmpRefresh-${key}\n\n触发旧统计请求` })
  await page.reload()
  await page.locator('#note-' + norm3.id).waitFor()
  await page.locator('#note-' + tmp.id).waitFor()
  assert.equal(await chipCount(), String(baseProjectOnly + 9), 'reload keeps authoritative stats')
  let firstHeld = true
  let staleReady = Promise.withResolvers()
  let staleRelease = Promise.withResolvers()
  await page.route('**/api/stats', async (route) => {
    if (!firstHeld) return route.continue()
    firstHeld = false
    const res = await route.fetch()
    staleReady.resolve()
    await staleRelease.promise
    await route.fulfill({ response: res })
  })
  // refreshMeta #1：编辑保存触发统计刷新，但响应被挂起（其快照是移动 norm3 之前的 22）
  await page.locator('#note-' + tmp.id).hover()
  await page.locator('#note-' + tmp.id).getByRole('button', { name: '编辑' }).click()
  await page.locator('#note-' + tmp.id).locator('textarea').fill(`# TmpRefresh-${key}\n\n已编辑触发旧统计请求`)
  await page.locator('#note-' + tmp.id).getByRole('button', { name: '保存' }).click()
  await staleReady.promise
  // 服务端再收纳 1 条（权威应为 23），并通过新建便签触发 refreshMeta #2
  await api(`/notes/${norm3.id}`, { scope: 'project_only', version: norm3.version }, 'PATCH')
  await page.fill('.composer textarea', `# Newer-${key}\n\n触发新统计请求`)
  await page.getByRole('button', { name: '记下' }).click()
  const afterOldMove = baseProjectOnly + 10
  await page.waitForFunction((expected) => {
    const b = [...document.querySelectorAll('.notes-filters button')].find((x) => x.textContent.trim().startsWith('项目资料'))
    return !!b && new RegExp('(^|\\D)' + expected + '(\\D|$)').test(b.textContent)
  }, afterOldMove, { timeout: 8000 })
  assert.equal(Number(await chipCount()), afterOldMove)
  // 放行旧响应：不得把计数回退
  staleRelease.resolve()
  await page.waitForTimeout(500)
  assert.equal(Number(await chipCount()), afterOldMove, 'late stale stats response must not overwrite newer value')
  await page.unroute('**/api/stats')
  assert.equal((await api('/stats')).notesProjectOnly, afterOldMove)

  // 跨 Projects / Today / Notes：Projects 详情展示收纳状态，且在 Projects 页收纳后返回 Notes 计数即时一致
  const norm4 = normals[3]
  await page.goto(BASE + '/projects')
  await page.locator('.proj-list-item', { hasText: key + '-stats' }).click()
  await page.locator('.proj-link-row', { hasText: 'Norm0-' + key }).getByText('项目资料').first().waitFor()
  const norm4Row = page.locator('.proj-link-row', { hasText: 'Norm3-' + key })
  await norm4Row.locator('.note-select-box').check()
  await page.getByRole('button', { name: /收纳已选（1）/ }).click()
  await modal.getByRole('button', { name: '确认收纳到项目' }).click()
  await modal.getByText('已处理 1 条：成功 1 条，失败 0 条').waitFor()
  await modal.getByRole('button', { name: '完成' }).click()
  await page.goto(BASE + '/today')
  await page.locator('.today-page').waitFor()
  await page.goto(BASE + '/notes')
  const afterCrossPage = baseProjectOnly + 11
  await page.waitForFunction((expected) => {
    const b = [...document.querySelectorAll('.notes-filters button')].find((x) => x.textContent.trim().startsWith('项目资料'))
    return !!b && new RegExp('(^|\\D)' + expected + '(\\D|$)').test(b.textContent)
  }, afterCrossPage, { timeout: 8000 })
  assert.equal(await chipCount(), String(afterCrossPage), 'Projects-page move updates Notes count across pages without reload')
  assert.equal((await api('/stats')).notesProjectOnly, afterCrossPage)
  console.log('PASS P2-1 batch/single/partial optimistic + authoritative stats, stale guard and cross-page Projects/Today/Notes')

  // ================= P2-2：标签范围计数 =================
  const tagName = 'dot635' + String(Date.now()).slice(-4)
  const tagProject = await api('/projects', { name: key + '-tags' })
  const mkTagged = async (text, tag) => {
    const n = await api('/notes', { content: `# ${text}\n\n#${tag}` })
    return n
  }
  const normalTagged = []
  for (let i = 0; i < 4; i++) normalTagged.push(await mkTagged(`TN${i}-${key}`, tagName))
  for (let i = 0; i < 8; i++) {
    const n = await mkTagged(`TP${i}-${key}`, tagName)
    await api(`/projects/${tagProject.id}/links`, { kind: 'note', id: n.id })
    await api(`/notes/${n.id}`, { scope: 'project_only', version: n.version }, 'PATCH')
  }
  for (let i = 0; i < 4; i++) {
    const n = await mkTagged(`TA${i}-${key}`, tagName)
    await api(`/notes/${n.id}`, { archived: true, version: n.version }, 'PATCH')
  }
  // 仅项目资料里存在的标签，用于验证当前范围 0 条时不误导
  const projOnlyTag = 'projonly' + String(Date.now()).slice(-4)
  for (let i = 0; i < 2; i++) {
    const n = await mkTagged(`PO${i}-${key}`, projOnlyTag)
    await api(`/projects/${tagProject.id}/links`, { kind: 'note', id: n.id })
    await api(`/notes/${n.id}`, { scope: 'project_only', version: n.version }, 'PATCH')
  }
  await page.goto(BASE + '/notes')
  await page.locator('#note-' + normalTagged[0].id).waitFor()
  const tagChip = (name) => page.locator('.notes-tag-rail .chip-tag', { hasText: '#' + name })
  const waitScoped = (name, expected) => page.waitForFunction(([n, text]) => {
    const chip = [...document.querySelectorAll('.notes-tag-rail .chip-tag')].find((el) => el.textContent.includes('#' + n))
    return !!chip && (chip.querySelector('.chip-count')?.textContent || '').trim() === text
  }, [name, expected], { timeout: 8000 })
  await waitScoped(tagName, '4 / 16 全局')
  assert.match(await tagChip(tagName).locator('.chip-count').innerText(), /^4 \/ 16 全局$/)
  assert.match(await tagChip(projOnlyTag).locator('.chip-count').innerText(), /^0 \/ 2 全局$/)
  // 筛选正常工作：点击后仅显示当前范围匹配的 4 条
  await tagChip(tagName).click()
  await page.locator('#note-' + normalTagged[2].id).waitFor()
  assert.equal(await page.locator('article.note:not(.note-skeleton)').count(), 4)
  // 项目资料范围：8 / 16 全局
  await projectChip().click()
  await page.locator('#note-' + (await api('/notes?tag=' + tagName + '&scope=project_only').then((r) => r[0].id))).waitFor()
  await waitScoped(tagName, '8 / 16 全局')
  assert.match(await tagChip(tagName).locator('.chip-count').innerText(), /^8 \/ 16 全局$/)
  // 全部范围：12 / 16 全局
  await page.getByRole('button', { name: '全部范围', exact: true }).click()
  await waitScoped(tagName, '12 / 16 全局')
  assert.match(await tagChip(tagName).locator('.chip-count').innerText(), /^12 \/ 16 全局$/)
  // 空结果不误导：普通范围点仅项目资料存在的标签 → 明确说明全局仍有 2 条并可一键切到全部范围
  await page.getByRole('button', { name: '普通', exact: true }).click()
  await waitScoped(projOnlyTag, '0 / 2 全局')
  await tagChip(projOnlyTag).click()
  await page.getByText(`当前范围「普通」没有 #${projOnlyTag} 的便签`).waitFor()
  await page.getByText(`全局共有 2 条带 #${projOnlyTag} 的便签`).waitFor()
  await page.getByRole('button', { name: '在全部范围查看' }).click()
  await page.locator('#note-' + (await api('/notes?tag=' + projOnlyTag + '&scope=all').then((r) => r[0].id))).waitFor()

  // 仅归档便签存在的标签：在「全部范围」空结果页明确提示已归档，主按钮改为「查看已归档」（不再出现死按钮）
  const archOnlyTag = 'archonly' + String(Date.now()).slice(-4)
  const archOnlyNote = await mkTagged(`AO-${key}`, archOnlyTag)
  await api(`/notes/${archOnlyNote.id}`, { archived: true, version: archOnlyNote.version }, 'PATCH')
  await page.goto(BASE + '/notes')
  await waitScoped(archOnlyTag, '0 / 1 全局')
  await tagChip(archOnlyTag).click()
  await page.getByRole('button', { name: '在全部范围查看' }).click()
  await page.getByText(`#${archOnlyTag} 的匹配便签均已归档`).waitFor()
  await page.getByText(`全局共有 1 条带 #${archOnlyTag} 的便签，均已归档`).waitFor()
  assert.equal(await page.getByRole('button', { name: '在全部范围查看' }).count(), 0, 'all-scope empty state must not show dead button')
  await page.getByRole('button', { name: '查看已归档' }).click()
  await page.locator('#note-' + archOnlyNote.id).waitFor()
  // 英文界面：同一空结果页显示英文文案与 View archived 按钮
  await page.evaluate(() => localStorage.setItem('pinboard-locale', 'en'))
  await page.goto(BASE + '/notes')
  await waitScoped(archOnlyTag, '0 / 1 total')
  await page.locator('.notes-tag-rail .chip-tag', { hasText: '#' + archOnlyTag }).click()
  await page.getByRole('button', { name: 'View in all scopes' }).click()
  await page.getByText(`All notes tagged #${archOnlyTag} are archived`).waitFor()
  assert.equal(await page.getByRole('button', { name: 'View in all scopes' }).count(), 0)
  await page.getByRole('button', { name: 'View archived' }).click()
  await page.locator('#note-' + archOnlyNote.id).waitFor()
  await page.evaluate(() => localStorage.setItem('pinboard-locale', 'zh'))
  await page.goto(BASE + '/notes')
  await waitScoped(tagName, '4 / 16 全局')
  await page.getByRole('button', { name: '全部范围', exact: true }).click()
  await waitScoped(tagName, '12 / 16 全局')
  // 标签本身未被删除/改写
  const tagsNow = await api('/tags')
  assert.ok(tagsNow.some((t) => t.name === tagName))
  assert.ok(tagsNow.some((t) => t.name === projOnlyTag))
  assert.equal((await api('/bootstrap')).tags.find((t) => t.name === tagName).notes, 16)
  // 390 窄屏 + 英文 i18n
  await page.getByRole('button', { name: '全部', exact: true }).click()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(BASE + '/notes')
  await waitScoped(tagName, '4 / 16 全局')
  await fits('mobile 390 notes tag counts')
  await shot('p2-tag-counts-mobile-390.png')
  await page.setViewportSize({ width: 1280, height: 860 })
  await page.goto(BASE + '/notes')
  await waitScoped(tagName, '4 / 16 全局')
  assert.match(await tagChip(tagName).locator('.chip-count').innerText(), /^4 \/ 16 全局$/)
  await shot('p2-tag-counts-desktop.png')
  await page.evaluate(() => localStorage.setItem('pinboard-locale', 'en'))
  await page.reload()
  const enChip = page.locator('.notes-tag-rail .chip-tag', { hasText: '#' + tagName })
  await waitScoped(tagName, '4 / 16 total')
  assert.match(await enChip.locator('.chip-count').innerText(), /^4 \/ 16 total$/)
  await page.evaluate(() => localStorage.setItem('pinboard-locale', 'zh'))
  await page.reload()
  console.log('PASS P2-2 scoped tag counts (normal/project/all/empty/en/mobile) without mutating tags')

  // ================= P2-3：敏感信息最小化 =================
  const secret = 'SYNTHETIC635SECRET' + String(Date.now())
  const secretContent = `https://example.invalid/reset?token=${secret}\npassword: synthetic-${secret}`
  const secretNote = await api('/notes', { content: secretContent })
  const titledSecret = await api('/notes', { content: `# 含密文档-${key}\n\nhttps://example.invalid/s/${secret}` })
  const plainUntitled = await api('/notes', { content: `普通未命名便签-${key}` })
  const titledDoc = await api('/notes', { content: `# 公开文档-${key}\n\n正常正文，可以直接展示` })

  await page.goto(BASE + '/notes')
  const secretCard = page.locator('#note-' + secretNote.id)
  await secretCard.waitFor()
  // 默认脱敏折叠：安全标题 + 脱敏摘要，页面中不出现合成凭据
  await secretCard.getByText(`#${secretNote.id} · 无标题`).waitFor()
  assert.equal(await secretCard.locator('.note-body-masked').count(), 1)
  const maskedText = await secretCard.innerText()
  assert.match(maskedText, /已脱敏预览/)
  assert.match(maskedText, /链接已脱敏/)
  assert.doesNotMatch(maskedText, new RegExp(secret))
  assert.doesNotMatch(await page.locator('.notes-filters').innerText(), new RegExp(secret))
  // 卡片内不直接出现完整链接；整页 DOM 此时也不含凭据
  assert.doesNotMatch(await page.content(), new RegExp(secret))
  // 点击「查看原文」才渲染原文；可再收起
  await secretCard.getByRole('button', { name: '查看原文' }).click()
  await secretCard.getByRole('button', { name: '收起原文' }).waitFor()
  assert.match(await secretCard.locator('.note-body').innerText(), new RegExp(secret))
  await secretCard.getByRole('button', { name: '收起原文' }).click()
  assert.equal(await secretCard.locator('.note-body-masked').count(), 1)
  assert.doesNotMatch(await secretCard.innerText(), new RegExp(secret))
  // 有标题但含秘密链接的便签也被折叠
  const titledSecretCard = page.locator('#note-' + titledSecret.id)
  await titledSecretCard.getByText(`#${titledSecret.id} · 含密文档-${key}`).waitFor()
  assert.equal(await titledSecretCard.locator('.note-body-masked').count(), 1)
  assert.doesNotMatch(await titledSecretCard.innerText(), new RegExp(secret))
  // 普通未命名便签：安全标题 + 脱敏摘要，点击查看原文
  const plainCard = page.locator('#note-' + plainUntitled.id)
  await plainCard.getByText(`#${plainUntitled.id} · 无标题`).waitFor()
  assert.equal(await plainCard.locator('.note-body-masked').count(), 1)
  assert.match(await plainCard.innerText(), new RegExp(`普通未命名便签-${key}`))
  await plainCard.getByRole('button', { name: '查看原文' }).click()
  await plainCard.getByRole('button', { name: '收起原文' }).waitFor()
  // 有标题且无敏感特征的文档保持直接展示
  const docCard = page.locator('#note-' + titledDoc.id)
  await docCard.getByText('正常正文，可以直接展示').waitFor()
  assert.equal(await docCard.locator('.note-body-masked').count(), 0)
  assert.equal(await docCard.getByRole('button', { name: '查看原文' }).count(), 0)
  await shot('p2-masked-preview-desktop.png')

  // 项目关联选择器：搜索正文命中，但选项标题只显示「#ID · 状态 · 无标题」，不含秘密
  const pickerProject = await api('/projects', { name: key + '-picker' })
  await page.goto(BASE + '/projects')
  await page.locator('.proj-list-item', { hasText: pickerProject.name }).click()
  await page.getByLabel('资源类型').selectOption('note')
  const pickerSearch = page.getByLabel('搜索资源标题或 ID')
  await pickerSearch.fill(secret.slice(0, 16))
  const matches = page.getByLabel('选择匹配项')
  await matches.locator('option[value="' + secretNote.id + '"]').waitFor({ state: 'attached' })
  const optionText = await matches.locator('option[value="' + secretNote.id + '"]').innerText()
  assert.equal(optionText, '#' + secretNote.id + ' · 未完成 · 无标题')
  assert.doesNotMatch(optionText, new RegExp(secret))
  assert.doesNotMatch(await matches.locator('option').allInnerTexts().then((a) => a.join('\n')), new RegExp(secret))
  // 选择后确认按钮/预览文本同样安全
  await matches.selectOption(String(secretNote.id))
  const pickerPanelText = await page.locator('.projects-page').innerText()
  assert.doesNotMatch(pickerPanelText, new RegExp(secret))
  await page.getByRole('button', { name: '确认关联' }).click()
  await page.locator('.proj-link-row', { hasText: '无标题' }).first().waitFor()
  const projDetailText = await page.locator('.projects-page').innerText()
  assert.doesNotMatch(projDetailText, new RegExp(secret))
  await page.setViewportSize({ width: 390, height: 844 })
  await fits('mobile 390 project link safe title')
  await shot('p2-safe-picker-mobile-390.png')
  await page.setViewportSize({ width: 1280, height: 860 })

  // 关系选择器与任务成果选择器（API 响应层不泄露）
  const relCand = await api('/relations/candidates?kind=note&q=' + encodeURIComponent(secret.slice(0, 16)))
  assert.ok(relCand.items.some((it) => it.stableRef.id === secretNote.id))
  assert.doesNotMatch(JSON.stringify(relCand), new RegExp(secret))
  const taskCand = await api('/tasks/candidates?kind=note&q=' + encodeURIComponent(secret.slice(0, 16)))
  assert.ok(taskCand.items.some((it) => it.id === secretNote.id))
  assert.doesNotMatch(JSON.stringify(taskCand), new RegExp(secret))
  assert.ok(taskCand.items.every((it) => !String(it.title).includes('example.invalid')))

  // 授权选择器（设置 → Agent 候选便签）：显示 #ID + 无标题，正文不进入候选标题
  await page.goto(BASE + '/settings')
  const agentCard = page.locator('.ib-agents')
  await agentCard.waitFor()
  await agentCard.getByRole('checkbox', { name: /notes:read/ }).check()
  const grantPicker = agentCard.getByTestId('grant-notes-picker')
  await grantPicker.getByPlaceholder('搜索便签标题、正文或 ID').fill(secret.slice(0, 16))
  const candidate = grantPicker.getByTestId('candidate-note-' + secretNote.id)
  await candidate.waitFor()
  const candTitle = await candidate.locator('.ib-grant-option-title').innerText()
  assert.match(candTitle, new RegExp('#' + secretNote.id + '\\s+无标题'))
  assert.doesNotMatch(candTitle, new RegExp(secret))
  await agentCard.getByRole('checkbox', { name: /notes:read/ }).uncheck()

  // Ctrl+K 搜索命中该便签但只显示安全标题与脱敏摘要；打开弹窗仍是脱敏预览，点击查看原文才显示
  await page.goto(BASE + '/notes')
  await page.locator('#note-' + secretNote.id).waitFor()
  await page.keyboard.press('Control+k')
  await page.locator('.palette-input').fill(secret)
  const hit = page.locator('.palette-item', { hasText: '无标题' }).first()
  await hit.waitFor()
  const paletteText = await page.locator('.palette').innerText()
  assert.doesNotMatch(paletteText, new RegExp(secret))
  await hit.click()
  const noteModal = page.locator('.modal-card')
  await noteModal.getByText('便签 #' + secretNote.id, { exact: true }).waitFor()
  await noteModal.locator('.note-body-masked').waitFor()
  assert.doesNotMatch(await noteModal.innerText(), new RegExp(secret))
  await noteModal.getByRole('button', { name: '查看原文' }).click()
  await noteModal.getByRole('button', { name: '收起原文' }).waitFor()
  assert.match(await noteModal.locator('.note-body').innerText(), new RegExp(secret))
  await noteModal.getByRole('button', { name: '关闭', exact: true }).first().click()

  // P2-1 & P2-4 回归：解除关联与项目归档都会触发 refreshMeta (/api/stats)，且孤立项目资料恢复弹窗不得泄露秘密 URL / 凭据
  const orphanSecret = 'ORPHANSECRET' + String(Date.now())
  const orphanProj = await api('/projects', { name: key + '-orphan-guard' })
  const orphanNote = await api('/notes', { content: `https://example.invalid/orphan?token=${orphanSecret}` })
  await api(`/projects/${orphanProj.id}/links`, { kind: 'note', id: orphanNote.id })
  await api(`/notes/${orphanNote.id}`, { scope: 'project_only', version: orphanNote.version }, 'PATCH')
  await page.goto(BASE + '/projects')
  await page.locator('.proj-list-item', { hasText: orphanProj.name }).click()
  const orphanRow = page.locator('.proj-link-row', { hasText: '#' + orphanNote.id })
  await orphanRow.waitFor()
  const statsAfterUnlink = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/stats' && r.ok())
  page.once('dialog', (d) => d.accept())
  await orphanRow.getByRole('button', { name: '解除关联' }).click()
  await statsAfterUnlink
  await page.locator('.scope-entry-bar.is-warn').waitFor()
  await page.locator('.scope-entry-bar').getByRole('button', { name: '恢复全局显示' }).click()
  await modal.waitFor()
  assert.doesNotMatch(await modal.innerText(), new RegExp(orphanSecret))
  assert.doesNotMatch(await modal.innerText(), /example\.invalid/)
  await modal.getByText('无标题').first().waitFor()
  await modal.getByRole('button', { name: '取消' }).click()
  await modal.waitFor({ state: 'detached' })

  // 通过项目归档再次产生孤立项目资料，验证归档也触发 /api/stats 且恢复弹窗不泄露秘密
  const archiveSecret = 'ARCHORPHANSECRET' + String(Date.now())
  const archiveProj = await api('/projects', { name: key + '-orphan-archive' })
  const archiveOrphanNote = await api('/notes', { content: `https://example.invalid/arch?token=${archiveSecret}` })
  await api(`/projects/${archiveProj.id}/links`, { kind: 'note', id: archiveOrphanNote.id })
  await api(`/notes/${archiveOrphanNote.id}`, { scope: 'project_only', version: archiveOrphanNote.version }, 'PATCH')
  await page.goto(BASE + '/projects')
  await page.locator('.proj-list-item', { hasText: archiveProj.name }).click()
  await page.locator('.proj-head').getByRole('button', { name: '归档项目' }).waitFor()
  const statsAfterArchive = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/stats' && r.ok())
  page.once('dialog', (d) => d.accept())
  await page.locator('.proj-head').getByRole('button', { name: '归档项目' }).click()
  await statsAfterArchive
  await page.locator('.scope-entry-bar.is-warn').waitFor()
  await page.locator('.scope-entry-bar').getByRole('button', { name: '恢复全局显示' }).click()
  await modal.waitFor()
  assert.doesNotMatch(await modal.innerText(), new RegExp(archiveSecret))
  assert.doesNotMatch(await modal.innerText(), /example\.invalid/)
  await modal.getByText('无标题').first().waitFor()
  await modal.getByRole('button', { name: '取消' }).click()
  await modal.waitFor({ state: 'detached' })

  await page.goto(BASE + '/notes')
  await page.locator('.scope-entry-bar.is-warn').waitFor()
  assert.match(await page.locator('.scope-entry-bar.is-warn').innerText(), /未关联活跃项目/)

  // P2-2 回归：资产抽屉关联便签默认脱敏折叠，点击「查看原文」才渲染全文
  const secretAsset = await api('/assets', { name: key + '-asset', kind: 'server', status: 'active' })
  const assetSecret = 'ASSETSECRET' + String(Date.now())
  const assetNote = await api('/notes', { content: `postgres://admin:${assetSecret}@db.internal:5432/app\n密码：${assetSecret}`, assetId: secretAsset.id })
  await page.goto(BASE + '/assets')
  await page.locator('.asset-card', { hasText: secretAsset.name }).click()
  const drawer = page.locator('.drawer')
  await drawer.waitFor()
  await drawer.locator('.note-body-masked').waitFor()
  const drawerText = await drawer.innerText()
  assert.match(drawerText, /已脱敏预览/)
  assert.match(drawerText, /链接已脱敏/)
  assert.doesNotMatch(drawerText, new RegExp(assetSecret))
  await drawer.getByRole('button', { name: '查看原文' }).click()
  await drawer.getByRole('button', { name: '收起原文' }).waitFor()
  assert.match(await drawer.innerText(), new RegExp(assetSecret))
  await drawer.getByRole('button', { name: '收起原文' }).click()
  await drawer.locator('.note-body-masked').waitFor()
  assert.doesNotMatch(await drawer.innerText(), new RegExp(assetSecret))
  await api(`/notes/${assetNote.id}`, undefined, 'DELETE')

  // P2-7 / Nit 2 回归：英文界面下脱敏占位符显示英文 [redacted link]
  await page.evaluate(() => localStorage.setItem('pinboard-locale', 'en'))
  await page.goto(BASE + '/notes')
  await secretCard.waitFor()
  const enMaskedText = await secretCard.innerText()
  assert.match(enMaskedText, /\[redacted link\]/)
  assert.doesNotMatch(enMaskedText, /链接已脱敏/)
  await page.evaluate(() => localStorage.setItem('pinboard-locale', 'zh'))

  assert.deepEqual(errors, [], 'browser page errors: ' + errors.join('; '))
  console.log('[e2e-issue635-p2] ALL CHECKS PASSED (stats/tag counts/safe previews + desktop/mobile/en)')
} finally {
  await browser.close()
}
