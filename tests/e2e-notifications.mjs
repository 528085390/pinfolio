import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { CHROME } from '../tools/chrome-path.mjs'
import { BASE } from './env.mjs'
import { login } from './login.mjs'

// 仅测试模式会关停投递任务，避免测试请求实际出站。
assert.equal((await (await fetch(BASE + '/api/health')).json()).testMode, true)
const browser = await chromium.launch({ executablePath: CHROME })
try {
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 }, locale: 'zh-CN' })
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await login(page, BASE, { pin: false })
  await page.locator('.nav-item[data-page="settings"]').click()
  const card = page.locator('#sec-notifications')
  const existing = await page.request.get(BASE + '/api/notifications')
  assert.deepEqual(await existing.json(), [], '测试实例已有通知渠道，停止写入')
  const button = name => card.getByRole('button', { name, exact: true })
  const field = name => card.locator('input[name=' + name + ']')
  await button('新建渠道').click()
  await field('url').fill('http://169.254.169.254/private')
  await button('保存').click()
  await card.getByText('请检查通知参数和目标地址').waitFor()
  const destination = 'https://8.8.8.8/private-test?token=preview'
  await field('url').fill(destination)
  assert.equal(await field('url').getAttribute('type'), 'password')
  await button('显示地址').click()
  assert.equal(await field('url').getAttribute('type'), 'text')
  assert.equal(await field('url').inputValue(), destination)
  await button('隐藏地址').click()
  assert.equal(await field('url').getAttribute('type'), 'password')
  await button('保存').click()
  await button('编辑').click()
  assert.equal(await field('url').inputValue(), '')
  await field('url').fill(destination)
  await button('显示地址').click()
  assert.equal(await field('url').inputValue(), destination)
  await field('url').clear()
  await field('gap').fill('60')
  await card.locator('[value=missing]').uncheck()
  await button('保存').click()
  await button('停用').click()
  await button('启用').waitFor()
  assert.ok(await button('测试发送').isDisabled())
  await button('启用').click()
  await button('测试发送').click()
  await card.getByText('等待投递').waitFor()
  await button('刷新').click()
  await button('编辑').click()
  assert.equal(await field('gap').inputValue(), '60')
  assert.equal(await card.locator('[value=missing]').isChecked(), false)
  await button('取消').click()
  await page.locator('button.chip', { hasText: 'English' }).first().click()
  await button('New channel').click()
  await page.setViewportSize({ width: 375, height: 800 })
  await button('Show URL').click()
  await button('Hide URL').waitFor()
  assert.ok(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
  await button('Email alerts').click()
  assert.equal(await field('password').getAttribute('type'), 'password')
  for (const theme of ['light', 'dark']) {
    for (const [style, wallpaper] of [['paper','off'], ['glass','off'], ['glass','on']]) {
      assert.ok(await card.evaluate((el, prefs) => {
        Object.assign(document.documentElement.dataset, prefs)
        const rect = el.getBoundingClientRect()
        return rect.left >= 0 && rect.right <= innerWidth + 1 && el.scrollWidth <= el.clientWidth + 1
      }, { theme, style, wallpaper }), theme + '/' + style + '/' + wallpaper)
    }
  }
  assert.doesNotMatch(await card.innerText(), /[一-鿿]/)
  for (const [name, value] of Object.entries({ host: '8.8.8.8', user: 'test', password: 'private-test',
    from: 'a@example.org', to: 'b@example.org' })) await field(name).fill(value)
  await card.locator('form .btn-primary').click()
  await card.getByText(/Email alerts · Enabled/).waitFor()
  assert.doesNotMatch(await card.innerText(), /private-test|example.org|8\.8\.8\.8/)
  page.on('dialog', dialog => dialog.accept())
  for (let n = 2; n; n--) {
    const buttons = card.locator('.set-zone .row button:last-child')
    await buttons.nth(n - 1).click()
    await buttons.nth(n - 1).waitFor({ state: 'detached' })
  }
  await card.getByText('No deliveries yet').waitFor()
  assert.deepEqual(errors, [])
  console.log('PASS notification channels and delivery history')
} finally {
  await browser.close()
}
