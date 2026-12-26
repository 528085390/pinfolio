import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { CHROME } from '../tools/chrome-path.mjs'
import { login } from './login.mjs'
import { BASE } from './env.mjs'

const browser = await chromium.launch({ executablePath: CHROME })
try {
  const page = await browser.newPage({ reducedMotion: 'reduce', viewport: { width: 390, height: 844 } })
  page.setDefaultTimeout(8000)
  await login(page)
  const host = { id: 'impact-ci', label: 'CI', note: '', online: false, series: [] }
  await page.route('**/api/hosts', route => route.fulfill({ json: { hosts: [host] } }))
  await page.goto(BASE + '/hosts')
  const button = page.locator('.hm-ops [title="查看影响"]')
  await page.locator('.hm-card').hover()
  await button.click()
  const drawer = page.locator('dialog.impact')
  await drawer.locator('.impact-stats').waitFor()
  assert.match(await drawer.innerText(), /未找到查询目标/)
  assert.doesNotMatch(await drawer.innerText(), /没有关联部署/)
  assert.ok(await drawer.evaluate(d => d.scrollWidth <= d.clientWidth))
  await page.keyboard.press('Escape')
  await drawer.waitFor({ state: 'detached' })
  assert.ok(await button.evaluate(b => document.activeElement === b))
  console.log('PASS 主机入口、告警优先、窄屏与焦点恢复')
} finally {
  await browser.close()
}
