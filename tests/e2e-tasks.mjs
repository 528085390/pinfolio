import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { BASE } from './env.mjs'
import { CHROME } from '../tools/chrome-path.mjs'
import { login } from './login.mjs'

const browser = await chromium.launch({ executablePath: CHROME })
try {
  const page = await browser.newPage({ locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(10000)
  await login(page)
  await page.locator('.nav-item[data-page="inbox"]').click()
  const title = 'Tasks-' + Date.now()
  const button = name => page.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog')
  await page.getByLabel('粘贴链接或文字').fill(title)
  await button('收录').click()
  await page.getByText('已收录，查看记录').click()
  await button('转待办').click()
  await dialog.getByText('打开任务').click()
  await page.waitForURL(BASE + '/tasks')
  await dialog.locator('h3', { hasText: title }).waitFor()
  await button('关闭').click()
  await button('新建任务').click()
  await page.getByLabel('任务标题').fill(title + '-review')
  await page.getByLabel('截止方式').selectOption('date')
  await page.getByLabel('截止时间', { exact: true }).fill('2025-01-01')
  await button('创建任务').click()
  await dialog.locator('h3', { hasText: title + '-review' }).waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  for (const [theme, style] of [['light','paper'],['dark','paper'],['dark','glass']]) {
    await page.evaluate(values => Object.assign(document.documentElement.dataset, values), { theme, style })
    for (const el of [dialog,page.locator('.tasks-page')]) assert.ok(await el.evaluate(n => n.scrollWidth <= n.clientWidth))
  }
  await button('开始任务').click()
  await dialog.getByText('进行中', { exact: true }).waitFor()
  await dialog.getByLabel('交付说明').fill('First')
  await button('提交验收').click()
  assert.ok(await button('退回修改').isDisabled())
  await dialog.getByLabel('退回理由（必填）').fill('Revise')
  await button('退回修改').click()
  await dialog.getByText('Revise').waitFor()
  await dialog.getByLabel('交付说明').fill('Final')
  await button('提交验收').click()
  await button('验收通过').click()
  await button('重新开启').waitFor()
  await button('关闭').click()
  await button('已完成').click()
  await page.locator('.ib-row', { hasText: title + '-review' }).waitFor()
  console.log('PASS task conversion, creation, delivery, revision, approval and mobile themes')
} finally { await browser.close() }
