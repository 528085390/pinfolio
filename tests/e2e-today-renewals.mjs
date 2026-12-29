import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { BASE } from './env.mjs'
import { CHROME } from '../tools/chrome-path.mjs'
import { login } from './login.mjs'

function shanghaiDay(offset = 0) {
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date())
  return new Date(Date.parse(today) + offset * 86400000).toISOString().slice(0, 10)
}

const browser = await chromium.launch({ executablePath: CHROME })
const createdIds = []
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(9000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await login(page, BASE, { pin: false })

  const api = async (path, data, method = data ? 'POST' : 'GET') => {
    const res = await page.request.fetch(BASE + '/api/' + path, { method, data })
    assert.ok(res.ok(), method + ' ' + path + ' ' + res.status())
    return res.json()
  }

  const fits = async selector => {
    const issues = await page.locator(selector).evaluateAll(nodes => nodes.filter(n =>
      n.scrollWidth > n.clientWidth + 1 || n.getBoundingClientRect().right > innerWidth + 1 ||
      n.getBoundingClientRect().left < -1).map(n => n.className))
    assert.deepEqual(issues, [], 'horizontal overflow in ' + selector)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  }

  // 1. 先检查当前无续费数据或既有基线状态
  const baseRen = await api('renewals?bucket=all&limit=50')
  const baseOverdue = baseRen.counts.overdue
  const baseWeek = baseRen.counts.week
  const baseMonth = baseRen.counts.month
  const baseNext30 = baseRen.next30

  const prefix = 'E2E-I38-' + Date.now()
  const addAsset = async (label, offset) => {
    const created = await api('assets', { name: prefix + '-' + label, kind: 'other', expiresAt: shanghaiDay(offset) })
    createdIds.push(created.id)
    return created
  }

  // 仅空库时验证 0/0 空态
  if (baseNext30 === 0 && baseOverdue === 0 && baseRen.counts.invalid === 0) {
    await page.goto(BASE + '/today')
    const card = page.locator('.today-renewals')
    await card.locator('.today-count').waitFor()
    assert.equal(await card.locator('.today-count').innerText(), '0')
    assert.equal(await card.locator('.today-more').count(), 0)
    assert.equal(await card.locator('.today-overdue-link').count(), 0)
    await card.getByText('暂无事项').waitFor()
    console.log('PASS empty renewal card shows 0 without overflow or overdue link')
  }

  // 2. 注入 Issue #38 复现夹具：未来 1..8 天共 8 项 + 逾期 2 天 1 项 + 31 天后 1 项（不应计入）
  for (let d = 1; d <= 8; d++) await addAsset('D' + d, d)
  const overdueAsset = await addAsset('OVER2', -2)
  await addAsset('D31', 31)

  const expectedWeek = baseWeek + 7
  const expectedMonth = baseMonth + 1
  const expectedNext30 = baseNext30 + 8
  const expectedOverdue = baseOverdue + 1
  const expectedAll = expectedNext30 + expectedOverdue + baseRen.counts.invalid
  const expectedRemaining = Math.max(0, expectedNext30 - 5)

  // 3. 桌面 1280px：首页计数、5 条预览、还有 N 条、独立逾期提示
  await page.goto(BASE + '/today')
  const card = page.locator('.today-renewals')
  await card.locator('.today-count').waitFor()
  assert.equal(await card.locator('.today-count').innerText(), String(expectedNext30))
  assert.equal(await card.locator('.today-entry').count(), 5)
  assert.equal(await card.locator('.today-more').innerText(), `还有 ${expectedRemaining} 条 · 查看更多`)
  assert.ok((await card.locator('.today-scope-chip').nth(0).innerText()).includes(String(expectedWeek)))
  assert.ok((await card.locator('.today-scope-chip').nth(1).innerText()).includes(String(expectedMonth)))
  assert.equal(await card.locator('.today-overdue-link').innerText(), `已逾期资产 ${expectedOverdue} 项`)
  await fits('.today-page, .today-renewals, .today-renewal-scopes, .today-overdue-link, .today-more')

  // 4. 点标题直达已展开的续费工作台 -> 「未来 30 天」
  await card.locator('h3 button').click()
  await page.waitForURL('**/assets?renewals=next30')
  const desk = page.locator('.renew')
  await desk.locator('.renew-toggle[aria-expanded="true"]').waitFor()
  const tab = name => desk.locator('.renew-tabs button').filter({ hasText: name })
  await tab(`未来 30 天 ${expectedNext30}`).waitFor()
  assert.equal(await tab('未来 30 天').getAttribute('aria-pressed'), 'true')
  assert.equal(await tab(`全部到期项 ${expectedAll}`).count(), 1)
  assert.equal(await tab(`已逾期 ${expectedOverdue}`).count(), 1)
  assert.equal(await tab(`本周 0–7 天 ${expectedWeek}`).count(), 1)
  assert.equal(await tab(`8–30 天 ${expectedMonth}`).count(), 1)
  assert.equal(await desk.locator('.renew-row').count(), Math.min(expectedNext30, 50))
  assert.equal(await desk.locator('.renew-row').filter({ hasText: prefix + '-OVER2' }).count(), 0)
  assert.equal(await desk.locator('.renew-row').filter({ hasText: prefix + '-D31' }).count(), 0)

  // 5. 刷新 /assets?renewals=next30 仍保持展开与对应标签
  await page.reload()
  await desk.locator('.renew-toggle[aria-expanded="true"]').waitFor()
  assert.equal(await tab('未来 30 天').getAttribute('aria-pressed'), 'true')

  // 6. 从首页点「还有 N 条 · 查看更多」/「本周 0–7 天」/「8–30 天」/「已逾期资产」直达对应范围
  await page.goto(BASE + '/today')
  await card.locator('.today-more').click()
  await page.waitForURL('**/assets?renewals=next30')
  assert.equal(await desk.locator('.renew-toggle').getAttribute('aria-expanded'), 'true')
  assert.equal(await tab('未来 30 天').getAttribute('aria-pressed'), 'true')

  await page.goto(BASE + '/today')
  await card.locator('.today-scope-chip').nth(0).click()
  await page.waitForURL('**/assets?renewals=week')
  assert.equal(await desk.locator('.renew-toggle').getAttribute('aria-expanded'), 'true')
  assert.equal(await tab('本周 0–7 天').getAttribute('aria-pressed'), 'true')
  assert.equal(await desk.locator('.renew-row').filter({ hasText: prefix + '-D8' }).count(), 0)

  await page.goto(BASE + '/today')
  await card.locator('.today-scope-chip').nth(1).click()
  await page.waitForURL('**/assets?renewals=month')
  assert.equal(await desk.locator('.renew-toggle').getAttribute('aria-expanded'), 'true')
  assert.equal(await tab('8–30 天').getAttribute('aria-pressed'), 'true')
  await desk.locator('.renew-row').filter({ hasText: prefix + '-D8' }).waitFor()

  await page.goto(BASE + '/today')
  await card.locator('.today-overdue-link').click()
  await page.waitForURL('**/assets?renewals=overdue')
  assert.equal(await desk.locator('.renew-toggle').getAttribute('aria-expanded'), 'true')
  assert.equal(await tab('已逾期').getAttribute('aria-pressed'), 'true')
  const overdueRow = desk.locator('.renew-row').filter({ hasText: prefix + '-OVER2' })
  await overdueRow.waitFor()

  // 7. 登记一次续费（推迟至 60 天后）验证不重复创建且首页/工作台同步减少
  await overdueRow.locator('.renew-pick').click()
  await desk.locator('[name=due]').fill(shanghaiDay(60))
  await desk.getByRole('button', { name: '确认续费' }).click()
  await desk.getByText('已登记续费', { exact: false }).waitFor()
  const history = await api('assets/' + overdueAsset.id + '/renewals')
  assert.equal(history.length, 1)
  await tab(`已逾期 ${baseOverdue}`).waitFor()

  await page.goto(BASE + '/today')
  await card.locator('.today-count').waitFor()
  assert.equal(await card.locator('.today-count').innerText(), String(expectedNext30))
  assert.equal(await card.locator('.today-overdue-link').count(), baseOverdue > 0 ? 1 : 0)

  // 8. 再补回一条逾期项，切 390×844 移动端验证首屏紧急概览在收录表单前且无横向溢出
  await addAsset('OVER2B', -2)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(BASE + '/today')
  const urgent = page.locator('.today-urgent')
  await urgent.waitFor()
  const urgentOverdue = urgent.getByRole('button', { name: `已逾期资产 ${expectedOverdue} 项` })
  await urgentOverdue.waitFor()
  const [urgentBox, captureBox] = await Promise.all([
    urgent.boundingBox(),
    page.locator('.ib-capture').boundingBox(),
  ])
  assert.ok(urgentBox && captureBox && urgentBox.y + urgentBox.height <= captureBox.y + 1,
    `mobile urgent bar (${urgentBox?.y}+${urgentBox?.height}) should appear above capture form (${captureBox?.y})`)
  assert.ok(urgentBox.y < 320, `mobile urgent bar should be in upper first screen, got y=${urgentBox.y}`)
  await fits('.today-page, .today-urgent, .today-urgent-pill, .today-renewals, .today-renewal-scopes, .today-overdue-link, .today-more')

  // 9. 移动端点击紧急概览「已逾期资产」直达展开的已逾期列表
  await urgentOverdue.click()
  await page.waitForURL('**/assets?renewals=overdue')
  await desk.locator('.renew-toggle[aria-expanded="true"]').waitFor()
  assert.equal(await tab('已逾期').getAttribute('aria-pressed'), 'true')
  await fits('.renew, .renew-tabs, .renew-body')

  // 10. 英文界面检查
  await page.evaluate(() => localStorage.setItem('pinboard-locale', 'en'))
  await page.goto(BASE + '/today')
  await page.locator('.today-urgent').waitFor()
  await page.locator('.today-urgent').getByText(`${expectedOverdue} overdue ${expectedOverdue === 1 ? 'asset' : 'assets'}`).waitFor()
  await card.getByText(`${expectedRemaining} more · View all`).waitFor()
  await fits('.today-page, .today-urgent, .today-urgent-pill, .today-renewals, .today-renewal-scopes, .today-overdue-link, .today-more')
  await page.evaluate(() => localStorage.removeItem('pinboard-locale'))

  assert.deepEqual(errors, [])
  console.log('PASS Issue #38 today renewals count/overflow, deep-linked expanded desk, overdue separation, mobile urgent strip and EN locale')
} finally {
  // 清理本用例创建的合成资产（避免污染同一隔离 runner 的后续用例）
  try {
    const pages = browser.contexts()[0]?.pages()
    const p = pages?.[0]
    if (p) {
      for (const id of createdIds) {
        await p.request.delete(BASE + '/api/assets/' + id).catch(() => {})
      }
    }
  } catch { /* ignore cleanup errors */ }
  await browser.close()
}
