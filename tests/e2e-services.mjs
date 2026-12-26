import { BASE } from './env.mjs'
import { CHROME as exe } from '../tools/chrome-path.mjs'
import { login } from './login.mjs'
import { chromium } from 'playwright-core'

// 服务页 e2e（对齐当前 .svc-tile 封面卡片 + DeploymentDetails + 抽屉编辑界面）。
// 自带合成数据（两个服务器、两个服务、一条部署），跑完在 finally 里清理干净，
// 所以无论空库（CI）还是已有台账的隔离实例都能稳定通过。
//
// 用法：node tests/run.mjs --only=services

const browser = await chromium.launch({ executablePath: exe })
const ctx = await browser.newContext({ viewport: { width: 1440, height: 950 }, locale: 'zh-CN' })
const page = await ctx.newPage()
const errors = []
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()) })
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message))
page.on('dialog', (d) => d.accept())

let failed = 0
const ok = (name, cond, extra) => {
  if (!cond) failed += 1
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond || !extra ? '' : '  → ' + extra))
}
const text = (loc) => loc.innerText().then((s) => s.replace(/\s+/g, ' ').trim())
const apiGet = () => ctx.request.get(BASE + '/api/services').then((r) => r.json())
const apiJson = async (url, method, body) => {
  const r = await ctx.request.fetch(BASE + url, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    data: body === undefined ? undefined : body,
  })
  return { status: r.status(), body: await r.json().catch(() => ({})) }
}

const seeded = process.env.E2E_IMPACT_FIXTURE === '1'
const SRV_A = 'e2e-srv-a'
const SRV_B = 'e2e-srv-b'
const SVC_A = 'e2e-svc-alpha'
const SVC_B = 'e2e-svc-beta'
const DEP_KEY = `${SRV_A}:${SVC_A}`
const SVC_A_NAME = 'E2E 服务 Alpha'
const SVC_B_NAME = 'E2E 服务 Beta'

const cardOf = (name) => page.locator('.svc-tile').filter({ has: page.locator('.svc-name', { hasText: name }) })

async function cleanup() {
  const cur = await apiGet().catch(() => null)
  if (!cur) return
  if (cur.deploys.some((d) => d.server === SRV_A && d.service === SVC_A)) {
    await apiJson('/api/services/deploys/' + encodeURIComponent(DEP_KEY) + '?confirm=' + encodeURIComponent(DEP_KEY), 'DELETE')
  }
  for (const id of [SVC_A, SVC_B]) {
    if (cur.services.some((s) => s.id === id)) {
      await apiJson('/api/services/catalog/' + encodeURIComponent(id) + '?confirm=' + encodeURIComponent(id), 'DELETE')
    }
  }
  for (const id of [SRV_A, SRV_B]) {
    if (cur.servers.some((s) => s.id === id)) {
      await apiJson('/api/services/servers/' + encodeURIComponent(id) + '?confirm=' + encodeURIComponent(id), 'DELETE')
    }
  }
}

try {
  await login(page)
  await page.goto(BASE + '/services', { waitUntil: 'networkidle' })
  await cleanup()

  const base = await apiGet()
  const baseSrv = base.servers.length
  const baseSvc = base.services.length
  const baseDep = base.deploys.length

  // 注入合成台账
  const r1 = await apiJson('/api/services/servers', 'POST', { id: SRV_A, name: 'E2E 节点 A', vendor: 'local', ip: '127.0.0.1', user: 'root' })
  const r2 = await apiJson('/api/services/servers', 'POST', { id: SRV_B, name: 'E2E 节点 B', vendor: 'local', ip: '127.0.0.2', user: 'root' })
  const r3 = await apiJson('/api/services/catalog', 'POST', { id: SVC_A, name: SVC_A_NAME, kind: 'service', summary: '初始说明 Alpha' })
  const r4 = await apiJson('/api/services/catalog', 'POST', { id: SVC_B, name: SVC_B_NAME, kind: 'service', summary: '初始说明 Beta' })
  const r5 = await apiJson('/api/services/deploys', 'POST', {
    server: SRV_A, service: SVC_A, path: '/opt/e2e-alpha', port: '8080', monitor: seeded ? [1] : [], run: 'systemd',
  })
  ok('合成台账创建成功', [r1, r2, r3, r4, r5].every((r) => r.status === 200 || r.status === 201),
    JSON.stringify([r1.status, r2.status, r3.status, r4.status, r5.status]))

  await page.goto(BASE + '/services', { waitUntil: 'networkidle' })
  await page.waitForSelector('.svc-tile', { timeout: 20000 })

  const d0 = await apiGet()
  const nSrv = d0.servers.length
  const nSvc = d0.services.length
  const nDep = d0.deploys.length

  // 1. 形态检查
  ok('服务页正常渲染', await page.locator('.page-svc').count() > 0)
  ok('卡片数 = services 数', await page.locator('.svc-grid .svc-tile').count() === nSvc,
    `tiles=${await page.locator('.svc-grid .svc-tile').count()} services=${nSvc}`)
  const countText = await text(page.locator('.svc-filter-count'))
  ok('头顶计数和台账一致',
    countText.includes(nSvc + ' 个服务') && countText.includes(nDep + ' 条部署') && countText.includes(nSrv + ' 台服务器'),
    countText)
  ok('没有心跳条（BeatStrip）', await page.locator('.beat-strip, .beat-row').count() === 0)
  ok('没有状态药丸（status-pill）', await page.locator('.status-pill').count() === 0)

  const chips = page.locator('.filters .chip')
  ok('筛选条是「全部」+ 每台机一颗', await chips.count() === nSrv + 1,
    `chips=${await chips.count()} servers=${nSrv}`)

  // 2. 服务器筛选
  const chipA = page.locator('.filters .chip').filter({ hasText: 'E2E 节点 A' })
  await chipA.click()
  ok('按节点 A 筛选保留 Alpha', await cardOf(SVC_A_NAME).count() === 1)
  ok('按节点 A 筛选隐藏 Beta', await cardOf(SVC_B_NAME).count() === 0)
  await chipA.click()
  ok('再次点击恢复全部', await page.locator('.svc-grid .svc-tile').count() === nSvc)

  // 3. 搜索与空态
  const search = page.getByPlaceholder('搜服务 / 端口 / 机器')
  await search.fill(SVC_B_NAME)
  ok('搜索收敛到 Beta', await cardOf(SVC_B_NAME).count() === 1 && await cardOf(SVC_A_NAME).count() === 0)
  await search.fill('zzz-不存在的服务-e2e')
  ok('搜不到时显示空态', (await text(page.locator('.page-svc'))).includes('没有匹配的服务'))
  await page.getByRole('button', { name: '清空搜索' }).click()
  ok('清空搜索恢复全部', await page.locator('.svc-grid .svc-tile').count() === nSvc)

  // 4. 部署详情与复制按钮
  const alphaDetails = page.locator('.svc-grid > div').filter({ has: page.locator('.svc-name', { hasText: SVC_A_NAME }) }).locator('.svc-details')
  ok('Alpha 渲染了部署详情折叠项', await alphaDetails.count() === 1)
  await alphaDetails.locator('summary').click()
  ok('展开后显示路径和端口', (await text(alphaDetails)).includes('/opt/e2e-alpha') && (await text(alphaDetails)).includes('8080'))
  ok('提供复制路径与复制端口按钮',
    await alphaDetails.getByRole('button', { name: '复制路径' }).count() === 1 &&
    await alphaDetails.getByRole('button', { name: '复制端口' }).count() === 1)

  const impact = page.locator('dialog.impact')
  const trigger = alphaDetails.getByRole('button', { name: '查看影响', exact: true })
  await trigger.click()
  await impact.locator('.impact-row').waitFor()
  const body = await text(impact)
  ok('影响抽屉显示部署、单副本风险与观测信号', body.includes('/opt/e2e-alpha') &&
    body.includes('8080') && body.includes('单副本风险') && await impact.locator(seeded ? '.impact-signal.healthy' : '.impact-signal.unknown').count() === 1)
  if (seeded) {
    await impact.locator('summary').click()
    const issues = impact.locator('details p')
    ok('只有未配置的 B 主机报 unknown_host', await issues.count() === 1 &&
      (await text(issues)).includes('unknown_host ' + SRV_B))
  }
  await page.keyboard.press('Escape')
  await impact.waitFor({ state: 'detached' })
  ok('Esc 恢复焦点', await trigger.evaluate(el => el === document.activeElement))
  if (seeded) {
    const patch = await apiJson('/api/services/deploys/' + encodeURIComponent(DEP_KEY), 'PATCH', { monitor: [2] })
    ok('改绑故障观测', patch.status === 200)
  }
  await alphaDetails.getByText('查看主机影响').click()
  await impact.locator('.impact-row').waitFor()
  if (seeded) ok('新鲜样本和失败心跳显示异常', await impact.locator('.impact-signal.down').count() === 1)
  ok('按宿主机查询', (await text(impact.locator('header'))).includes('E2E 节点 A'))
  // 模拟取消后仍完成的旧请求。用程序触发背景入口，让同一抽屉在不卸载时切换查询。
  await page.evaluate(() => {
    const original = window.fetch
    window.fetch = async (url, init) => {
      if (!String(url).includes('/services/impact?kind=service')) return original(url, init)
      window.fetch = original
      const response = await original(url, { ...init, signal: undefined })
      await new Promise(resolve => { window.releaseImpact = resolve })
      return response
    }
  })
  await trigger.evaluate(el => el.click())
  await page.waitForFunction(() => !!window.releaseImpact)
  ok('切换查询清空旧明细', await impact.locator('.spinner').count() === 1 &&
    await impact.locator('.impact-row').count() === 0)
  await alphaDetails.getByText('查看主机影响').evaluate(el => el.click())
  await impact.locator('.impact-row').waitFor()
  await page.evaluate(async () => {
    window.releaseImpact()
    delete window.releaseImpact
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  ok('迟到的服务响应不会覆盖主机查询', (await text(impact.locator('header'))).includes('E2E 节点 A'))
  await impact.getByRole('button', { name: '关闭' }).click()

  await page.keyboard.press('Control+k')
  await page.locator('.palette-input').fill(SVC_A_NAME)
  await page.locator('.palette-item', { hasText: SVC_A_NAME }).click()
  await page.locator('.drawer').getByPlaceholder('例如 WorkBuddy 网关（OpenAI 兼容）').waitFor()
  ok('命令面板打开匹配服务的抽屉', await page.locator('.drawer input').evaluateAll(
    (inputs, target) => inputs.some(el => el.value === target), SVC_A_NAME))
  await page.keyboard.press('Escape')
  await page.locator('.drawer').waitFor({ state: 'detached' })

  // 5. 编辑抽屉并验证落盘
  await page.locator(`button.svc-op[title="编辑「${SVC_A_NAME}」"]`).click()
  await page.waitForSelector('.drawer', { timeout: 8000 })
  await page.locator('.drawer').getByText('查看影响').click()
  await impact.locator('.impact-row').waitFor()
  await page.keyboard.press('Escape')
  await impact.waitFor({ state: 'detached' })
  ok('Esc 保留下层编辑抽屉', await page.locator('.drawer[data-state="open"]').count() === 1)
  const updatedSummary = '已更新说明 Alpha'
  await page.locator('.drawer').getByPlaceholder('例如 WorkBuddy 网关（OpenAI 兼容）').fill(updatedSummary)
  await page.locator('.drawer').getByRole('button', { name: '保存' }).click()
  await page.waitForSelector('.drawer', { state: 'detached', timeout: 8000 })
  const d1 = await apiGet()
  const savedA = d1.services.find((s) => s.id === SVC_A)
  ok('编辑抽屉保存后可从接口读回新说明', savedA?.summary === updatedSummary, JSON.stringify(savedA))

  // 6. 删除护栏：有部署挂着的服务不许删
  const blocked = await apiJson('/api/services/catalog/' + encodeURIComponent(SVC_A) + '?confirm=' + encodeURIComponent(SVC_A), 'DELETE')
  ok('有部署挂载时禁止删除服务', blocked.status === 400 || blocked.status === 409, 'HTTP ' + blocked.status)

  // 7. 清理并核对回到基线
  await cleanup()
  const after = await apiGet()
  ok('清理后回到台账基线',
    after.servers.length === baseSrv && after.services.length === baseSvc && after.deploys.length === baseDep,
    `after=${after.servers.length}/${after.services.length}/${after.deploys.length} base=${baseSrv}/${baseSvc}/${baseDep}`)
} catch (err) {
  failed += 1
  console.error('Test error:', err)
} finally {
  try { await cleanup() } catch { /* ignore */ }
  ok('页面没有 console / pageerror', errors.length === 0, JSON.stringify(errors).slice(0, 400))
  console.log(errors.length ? 'ERRORS: ' + JSON.stringify(errors, null, 1) : 'ERRORS: none')
  await browser.close()
  if (failed) {
    console.log('[e2e-services] ' + failed + ' 条失败')
    process.exit(1)
  }
  console.log('[e2e-services] 全绿')
}
