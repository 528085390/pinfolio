import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { BASE } from './env.mjs'
import { CHROME } from '../tools/chrome-path.mjs'
import { login } from './login.mjs'

const browser = await chromium.launch({ executablePath: CHROME })
try {
  const page = await browser.newPage({ locale: 'zh-CN', timezoneId: 'America/New_York' })
  page.setDefaultTimeout(7000)
  await login(page)
  const name = 'E2E-续费-' + Date.now()
  const asset = await fetch(BASE + '/api/assets', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, kind: 'other', expiresAt: '2001-02-01' }) }).then(r => r.json())
  assert.ok(asset.id)
  await page.goto(BASE + '/assets')
  const desk = page.locator('.renew')
  await desk.locator('.renew-toggle').click()
  const row = desk.locator('.renew-row').filter({ hasText: name })
  await row.locator('strong').waitFor()
  await desk.getByText('已逾期', { exact: false }).first().click()
  await row.waitFor()
  assert.equal(await row.locator('strong').count(), 0)
  await row.getByText('稍后提醒').click()
  await row.getByText('取消稍后提醒').waitFor()
  await row.locator('.renew-pick').click()
  await desk.locator('[name=due]').fill('2099-02-28')
  await desk.locator('[name=amount]').fill('12.34')
  await desk.locator('[type=checkbox]').check()
  await desk.locator('textarea').fill(name)
  await desk.getByText('确认续费').click()
  await desk.getByText('已登记续费', { exact: false }).waitFor()
  await desk.getByText('CNY 12.34', { exact: false }).waitFor()
  const history = await fetch(BASE + '/api/assets/' + asset.id + '/renewals').then(r => r.json())
  assert.equal(history.length, 1)
  assert.equal(history[0].amountMinor, 1234)
  assert.ok(history[0].noteId)
  await page.setViewportSize({ width: 390, height: 844 })
  for (const [theme, style] of [['light', 'paper'], ['dark', 'paper'], ['dark', 'glass']]) {
    await page.evaluate(values => Object.assign(document.documentElement.dataset, values), { theme, style })
    assert.ok(await desk.evaluate(el => el.scrollWidth <= el.clientWidth))
    assert.ok(await desk.getByText('确认续费').count() === 0)
  }
  console.log('PASS 续费工作台提醒、稍后、实付、关联便签与历史')
} finally {
  await browser.close()
}
