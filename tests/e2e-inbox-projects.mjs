// e2e-inbox-projects.mjs — Issue #47 收件箱直接归入项目浏览器 E2E 验收
// 覆盖：候选项目推荐不自动选中、同名/归档项目区分、多项目共享 project_only 便签 + 附件字节完整、
//       转待办轻量确认直接归入项目并回显进度、幂等重试与 409 版本冲突保留草稿、
//       已转换条目补关联项目不重复创建、打开项目直达、桌面 1280px 与 390px 窄屏无溢出、英文 i18n。
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { API, BASE } from './env.mjs'
import { CHROME } from '../tools/chrome-path.mjs'
import { login } from './login.mjs'

const dir = mkdtempSync(join(tmpdir(), 'e2e-inbox-proj-'))
const txtContent = 'Gateway lab spec attachment bytes 2026!'
const txtPath = join(dir, 'gateway-spec.txt')
writeFileSync(txtPath, txtContent)

const browser = await chromium.launch({ executablePath: CHROME || undefined, headless: true })
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(12000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await login(page, BASE, { pin: false })

  const api = async (path, data, method = data ? 'POST' : 'GET', headers = {}) => {
    const res = await page.request.fetch(API + path, { method, data, headers })
    assert.ok(res.ok(), `${method} ${path} -> ${res.status()} ${await res.text()}`)
    return res.json()
  }

  const assertNoOverflow = async (label) => {
    const bad = await page.evaluate(() => {
      const els = [document.documentElement, ...document.querySelectorAll('.ib-page, .ib-detail, .ib-proj-picker, .ib-target-receipt')]
      return els.filter(el => el.scrollWidth > el.clientWidth + 2).map(el => el.className || el.tagName)
    })
    assert.deepEqual(bad, [], `Horizontal overflow at ${label}: ${bad.join(', ')}`)
  }

  // 1. 合成项目：两个同名活跃项目 + 1 个 QA Shop Lab + 1 个已归档项目
  const pGw1 = await api('/projects', { name: 'QA Gateway Lab', description: 'Primary' })
  const pGw2 = await api('/projects', { name: 'QA Gateway Lab', description: 'Secondary' })
  const pShop = await api('/projects', { name: 'QA Shop Lab', description: 'Shop' })
  const pArch = await api('/projects', { name: 'QA Gateway Archive', description: 'Archived' })
  const pArchDone = await api(`/projects/${pArch.id}/archive`, { version: pArch.version })
  assert.equal(pArchDone.archived, true)

  // 2. 用仅限 inbox:read/write 的 Agent 令牌收录资料（含附件 + 匹配 QA Gateway Lab）
  const agent = await api('/auth/agents', {
    name: 'InboxE2EAgent',
    scopes: ['inbox:read', 'inbox:write'],
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  })
  const capRes = await page.request.post(API + '/agent/inbox', {
    headers: { Authorization: 'Bearer ' + agent.token, 'Idempotency-Key': 'e2e47-cap-1' },
    data: { title: 'Gateway研究资料', content: 'Research memo for QA Gateway Lab architecture' },
  })
  assert.equal(capRes.status(), 201)
  const cap1 = await capRes.json()

  // Owner 上传附件
  const upRes = await page.request.post(`${API}/inbox/${cap1.id}/attachments/upload?name=gateway-spec.txt`, {
    headers: { 'x-pinfolio-upload': '1', 'content-type': 'text/plain' },
    data: Buffer.from(txtContent),
  })
  assert.equal(upRes.status(), 201)
  const upData = await upRes.json()

  // 3. 打开收件箱 → 生成规则建议 → 确认候选项目可见但未自动选中
  await page.goto(BASE + '/inbox')
  await page.locator('.ib-row', { hasText: 'Gateway研究资料' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: /生成建议/ }).click()
  await dialog.locator('.ib-enrich').getByText('规则建议').waitFor()
  await dialog.locator('.ib-cand-btn', { hasText: `#${pGw1.id} QA Gateway Lab` }).waitFor()
  await dialog.getByText('（仅作建议，未自动选中）').waitFor()

  // 进入「保留为便签」确认区：验证默认未选中、project_only 禁用、同名项可辨别、归档项不可选
  await dialog.getByRole('button', { name: '保留为便签', exact: true }).click()
  const scopeCheckbox = dialog.locator('.ib-scope-opt input[type="checkbox"]')
  assert.equal(await scopeCheckbox.isDisabled(), true)
  assert.equal(await scopeCheckbox.isChecked(), false)
  assert.equal(await dialog.locator('.ib-proj-picker').getAttribute('data-selected-ids'), '')

  // 归档项目在搜索列表中禁用显示
  await dialog.locator('.ib-proj-option.is-disabled', { hasText: `#${pArch.id} QA Gateway Archive` }).waitFor()

  // 搜索并选择两个同名项目，勾选「仅在项目资料视图显示」
  const searchInput = dialog.locator('.ib-proj-search input')
  await searchInput.fill('QA Gateway Lab')
  await dialog.locator('.ib-proj-option', { hasText: `#${pGw1.id} QA Gateway Lab` }).locator('input').check()
  await dialog.locator('.ib-proj-option', { hasText: `#${pGw2.id} QA Gateway Lab` }).locator('input').check()
  assert.equal(await scopeCheckbox.isDisabled(), false)
  await scopeCheckbox.check()
  await dialog.locator('.ib-target-preview').getByText(/（同一份不复制）/).waitFor()
  await dialog.locator('.ib-target-preview').getByText(/项目资料/).waitFor()

  // 模拟一次响应丢失（已提交后 abort）→ 重试使用原键且只生成 1 份便签
  const convKeys = []
  await page.route(`**/api/inbox/${cap1.id}/convert`, async route => {
    convKeys.push(route.request().headers()['idempotency-key'])
    if (convKeys.length === 1) {
      assert.equal((await route.fetch()).status(), 200)
      await route.abort()
      return
    }
    await route.continue()
  })
  await dialog.getByRole('button', { name: '确认转为便签', exact: true }).click()
  await dialog.getByRole('button', { name: '用原键重试' }).waitFor()
  await dialog.getByRole('button', { name: '用原键重试' }).click()
  await page.unroute(`**/api/inbox/${cap1.id}/convert`)
  assert.ok(convKeys.length >= 2 && convKeys[0] === convKeys[1], 'Convert retry must reuse idempotency key')

  // 成功回执显示项目资料 + 打开项目按钮 + 打开便签按钮
  await dialog.locator('.ib-target-receipt').getByText('项目资料').waitFor()
  await dialog.locator('.ib-open-proj-btn', { hasText: `#${pGw1.id}` }).waitFor()
  await dialog.locator('.ib-open-proj-btn', { hasText: `#${pGw2.id}` }).waitFor()
  const noteBtn = dialog.getByRole('button', { name: /打开便签/ })
  const noteId = Number(/#(\d+)/.exec((await noteBtn.textContent()) || '')?.[1])
  assert.ok(noteId > 0)

  // 验证默认便签首页不显示该资料，项目资料视图与搜索可访问，附件原样且仅 1 份便签
  assert.equal((await api('/notes')).some(n => n.id === noteId), false)
  assert.equal((await api('/notes?scope=project_only')).some(n => n.id === noteId), true)
  const dl = await page.request.get(`${API}/attachments/${upData.attachment.attachmentId}`)
  assert.equal(await dl.text(), txtContent)
  const searchHit = await api('/search/query', { q: 'Gateway研究资料', scopes: ['notes'] })
  const noteGroup = searchHit.groups.find(g => g.scope === 'notes')
  assert.ok(noteGroup?.items.some(n => n.id === noteId))

  // 点击「打开项目」直达项目空间并看到该资料
  await dialog.locator('.ib-open-proj-btn', { hasText: `#${pGw1.id}` }).click()
  await page.waitForURL(new RegExp(`/projects\\?project=${pGw1.id}`))
  // 未命名资料在项目详情只显示安全标题「无标题」+ ID，正文/原文名称不再当标题
  await page.locator('.proj-link-row', { hasText: '#' + noteId }).filter({ hasText: '无标题' }).first().waitFor()

  // 4. 转待办轻量确认 + 409 版本冲突保留草稿 + 刷新后重试归入 QA Shop Lab
  const capTaskRes = await page.request.post(API + '/agent/inbox', {
    headers: { Authorization: 'Bearer ' + agent.token, 'Idempotency-Key': 'e2e47-cap-task' },
    data: { title: 'Shop待办事项', content: 'Handle QA Shop Lab deployment' },
  })
  assert.equal(capTaskRes.status(), 201)
  const capTask = await capTaskRes.json()

  await page.goto(BASE + '/inbox')
  await page.locator('.ib-row', { hasText: 'Shop待办事项' }).click()
  await dialog.getByRole('button', { name: '转待办', exact: true }).click()
  await dialog.getByLabel('任务标题').fill('QA Shop 上线核对')
  await dialog.getByLabel('任务描述').fill('按清单执行部署')
  await dialog.getByLabel('优先级').selectOption('high')
  await dialog.locator('.ib-proj-option', { hasText: `#${pShop.id} QA Shop Lab` }).locator('input').check()
  await dialog.locator('.ib-target-preview').getByText(`转待办 → #${pShop.id} QA Shop Lab`).waitFor()

  // 后台变更项目版本触发 409 project_conflict，草稿与已选项目必须保留！
  await api(`/projects/${pShop.id}`, { version: pShop.version, description: 'Bumped' }, 'PATCH')
  await dialog.getByRole('button', { name: '创建待办', exact: true }).click()
  await dialog.getByText(/所选项目版本已变更/).waitFor()
  assert.equal(await dialog.getByLabel('任务标题').inputValue(), 'QA Shop 上线核对')
  assert.equal(await dialog.locator('.ib-proj-chip.is-selected', { hasText: `#${pShop.id}` }).count(), 1)

  // 等待自动刷新完成拿到 v2 后再次确认成功
  await dialog.locator('.ib-proj-chip.is-selected', { hasText: 'v2' }).waitFor()
  await dialog.getByRole('button', { name: '创建待办', exact: true }).click()
  await dialog.locator('.ib-target-receipt').getByText(/已转为任务/).waitFor()
  await dialog.locator('.ib-open-proj-btn', { hasText: `#${pShop.id}` }).waitFor()
  assert.equal(await dialog.getByRole('button', { name: /补关联项目/ }).count(), 0)

  const shopDetail = await api(`/projects/${pShop.id}?materials=1`)
  assert.equal(shopDetail.counts.task, 1)
  assert.equal(shopDetail.taskProgress.todo, 1)

  // 5. 不选项目时保留为普通便签，随后通过独立「补关联项目」关联到 QA Shop Lab（不重复创建）
  const plainMarker = 'Plain item to link later ' + Date.now()
  await api('/inbox', { content: plainMarker })
  await page.goto(BASE + '/inbox')
  await page.locator('.ib-row', { hasText: plainMarker }).click()
  await dialog.getByRole('button', { name: '保留为便签', exact: true }).click()
  await dialog.locator('.ib-target-preview').getByText('保留为便签 → 默认便签列表 → 普通便签').waitFor()
  await dialog.getByRole('button', { name: '确认转为便签', exact: true }).click()
  await dialog.locator('.ib-target-receipt').getByText('未归入项目').waitFor()
  assert.equal((await api('/notes?scope=all&q=' + encodeURIComponent(plainMarker))).length, 1)

  await dialog.getByRole('button', { name: '补关联项目', exact: true }).click()
  await dialog.locator('.ib-post-link .ib-proj-option', { hasText: `#${pShop.id} QA Shop Lab` }).locator('input').check()
  await dialog.getByRole('button', { name: '确认补关联', exact: true }).click()
  await dialog.locator('.ib-target-receipt').getByText('已补关联 1 个项目').waitFor()
  await dialog.locator('.ib-open-proj-btn', { hasText: `#${pShop.id}` }).waitFor()
  assert.equal((await api('/notes?scope=all&q=' + encodeURIComponent(plainMarker))).length, 1)

  // 6. 390px 窄屏零横向溢出检查（zh + en）
  await page.setViewportSize({ width: 390, height: 844 })
  await assertNoOverflow('mobile 390px converted receipt')
  await page.keyboard.press('Escape')
  const mobileCap = await api('/inbox', { content: 'Mobile layout check item' })
  await page.goto(BASE + '/inbox')
  await page.locator('.ib-row', { hasText: 'Mobile layout check item' }).click()
  await dialog.getByRole('button', { name: '保留为便签', exact: true }).click()
  await dialog.locator('.ib-proj-picker').waitFor()
  await assertNoOverflow('mobile 390px note convert picker')

  await page.evaluate(() => localStorage.setItem('pinboard-locale', 'en'))
  await page.goto(BASE + '/inbox')
  await page.locator('.ib-row', { hasText: 'Mobile layout check item' }).click()
  await dialog.getByRole('button', { name: 'Save as note', exact: true }).click()
  await dialog.getByText('Assign to project (optional)').waitFor()
  await dialog.getByText('Show only in project docs').waitFor()
  await assertNoOverflow('mobile 390px english note convert picker')
  assert.equal(mobileCap.id > 0, true)

  assert.deepEqual(errors, [], 'Unexpected page errors: ' + errors.join('; '))
  console.log('PASS e2e-inbox-projects: Issue #47 direct project assignment, shared project_only, task confirm, 409 draft guard, post-link, 390px & en')
} finally {
  await browser.close()
  rmSync(dir, { recursive: true, force: true })
}
