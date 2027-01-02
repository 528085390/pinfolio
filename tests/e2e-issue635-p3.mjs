// e2e-issue635-p3.mjs — Pinfolio #635 P3：Today 空队列提示在壁纸/浅深色/移动端可读 + 捕获→交付完成后教程默认收起且仍可打开
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { CHROME } from '../tools/chrome-path.mjs'
import { BASE } from './env.mjs'
import { login } from './login.mjs'

const SHOT_DIR = process.env.QA_SCREENSHOT_DIR || ''
const browser = await chromium.launch({ executablePath: CHROME })
const shot = async (page, name) => {
  if (!SHOT_DIR) return
  const { mkdirSync } = await import('node:fs')
  const { join } = await import('node:path')
  mkdirSync(SHOT_DIR, { recursive: true })
  await page.screenshot({ path: join(SHOT_DIR, name.replace(/\.png$/, '.jpg')), type: 'jpeg', quality: 82, fullPage: false })
}

async function measureContrast(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel)
    if (!el) return null
    const cs = getComputedStyle(el)
    const parse = (v) => {
      const m = String(v).match(/[\d.]+/g)
      if (!m) return null
      const n = m.map(Number)
      return { r: n[0], g: n[1], b: n[2], a: n.length > 3 ? n[3] : 1 }
    }
    const lum = ({ r, g, b }) => {
      const f = (x) => { const v = x / 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4) }
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
    }
    const bg = parse(cs.backgroundColor)
    const fg = parse(cs.color)
    if (!bg || !fg) return null
    const contrast = (a, b) => {
      const l1 = lum(a), l2 = lum(b)
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
    }
    // 半透明底按最坏情况（纯白/纯黑壁纸）合成后分别计算对比度，取较小值；不透明底时两者一致。
    const composite = (over) => ({
      r: bg.r * bg.a + over * (1 - bg.a),
      g: bg.g * bg.a + over * (1 - bg.a),
      b: bg.b * bg.a + over * (1 - bg.a),
      a: 1,
    })
    const ratio = Math.min(contrast(composite(255), fg), contrast(composite(0), fg))
    return { bg, fg, ratio: Math.round(ratio * 100) / 100, text: el.textContent || '' }
  }, selector)
}

try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  const page = await context.newPage()
  page.setDefaultTimeout(12000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await login(page, BASE, { pin: false })
  // 本用例共享 CI 隔离实例（可能已有其它用例留下的逾期/事件/续费数据）：
  // 仅对「空队列」相关读取做路由替身，保证 .today-empty 出现，专注验证对比度与可读性。
  const emptyJson = { items: [], total: 0, nextCursor: null }
  await page.route((u) => u.pathname === '/api/tasks' && ['overdue', 'today'].includes(u.searchParams.get('view') || ''), (route) => route.fulfill({ json: emptyJson }))
  await page.route((u) => u.pathname === '/api/events' && u.searchParams.get('severity') === 'critical', (route) => route.fulfill({ json: emptyJson }))
  await page.route((u) => u.pathname === '/api/renewals', (route) => route.fulfill({ json: { items: [], total: 0, next30: 0, counts: { overdue: 0, week: 0, month: 0, invalid: 0 } } }))
  // 教程初始可见性：屏蔽共享库内既有完成记录的影响，后续 fresh context 再验证真实接口返回 completed:true。
  let mockGuideIncomplete = true
  await page.route('**/api/tasks/workflow-complete', (route) => route.fulfill({ json: { completed: mockGuideIncomplete ? false : true } }))
  const key = 'P3-' + Date.now()

  // 1) 背景图片（玻璃 + 壁纸）+ 浅/深色 + 桌面/移动端：空队列提示可读
  let index = 0
  for (const theme of ['light', 'dark']) {
    await page.evaluate((t) => {
      localStorage.setItem('pinboard-locale', 'zh')
      localStorage.setItem('pinboard-style', 'glass')
      localStorage.setItem('pinboard-theme', t)
      localStorage.setItem('pinboard-wallpaper', 'wallpapers/street.jpg')
    }, theme)
    await page.reload()
    await page.waitForURL(BASE + '/today')
    await page.locator('.today-empty').waitFor()
    assert.equal(await page.locator('html').getAttribute('data-style'), 'glass')
    assert.equal(await page.locator('html').getAttribute('data-wallpaper'), 'on')
    assert.equal(await page.locator('html').getAttribute('data-theme'), theme)
    for (const vp of [{ width: 1280, height: 860, label: 'desktop' }, { width: 390, height: 844, label: 'mobile' }]) {
      await page.setViewportSize(vp)
      await page.locator('.today-empty').waitFor()
      const nav = await measureContrast(page, '.today-empty')
      const btn = await measureContrast(page, '.today-empty button')
      assert.ok(nav && btn, 'empty bar computed styles available')
      assert.ok(nav.bg.a >= 0.9, `${theme}/${vp.label}: empty bar needs near-opaque surface, got alpha ${nav.bg.a}`)
      assert.ok(nav.ratio >= 4.5, `${theme}/${vp.label}: empty bar worst-case contrast ${nav.ratio}`)
      assert.ok(btn.bg.a >= 0.9, `${theme}/${vp.label}: empty button background alpha ${btn.bg.a}`)
      assert.ok(btn.ratio >= 4.5, `${theme}/${vp.label}: empty button worst-case contrast ${btn.ratio}`)
      // 非透明卡片底后仍有内容宽度约束与触控高度
      const layout = await page.evaluate(() => {
        const nav = document.querySelector('.today-empty')
        const b = document.querySelector('.today-empty button')
        const r = nav.getBoundingClientRect()
        return {
          overflow: document.documentElement.scrollWidth > innerWidth + 1 || r.right > innerWidth + 1,
          btnHeight: b ? b.getBoundingClientRect().height : 0,
          backdrop: getComputedStyle(nav).backgroundColor,
        }
      })
      assert.equal(layout.overflow, false, `${theme}/${vp.label}: overflow`)
      if (vp.label === 'mobile') assert.ok(layout.btnHeight >= 34, `${theme}/${vp.label}: tap height ${layout.btnHeight}`)
      await shot(page, `p3-today-empty-${theme}-${vp.label}-${index++}.png`)
    }
  }
  await page.setViewportSize({ width: 1280, height: 860 })
  console.log('PASS P3 contrast: empty queue bar opaque/high-contrast on wallpaper (light/dark, 1280/390)')

  // 2) 捕获 → 任务 → 交付 完成后教程自动收起；仍可通过「查看示例」打开
  // 先确认初始默认展示教程
  await page.goto(BASE + '/today')
  await page.locator('.today-guide').waitFor()
  await page.getByRole('button', { name: '跳过示例' }).waitFor()
  // 通过今日页快捷收录完成捕获（收录后教程按既有行为先收起）
  const capturedText = key + '-captured'
  await page.getByLabel('粘贴链接或文字').fill(capturedText)
  await page.getByRole('button', { name: '收录', exact: true }).click()
  await page.getByText('已收录，查看记录').click()
  await page.getByRole('button', { name: '关闭', exact: true }).click()
  // 收录记录转为任务并提交交付（模拟完整 捕获→任务→交付 流程）
  const api = async (path, data, method) => {
    const res = await page.request.fetch(BASE + '/api/' + path, {
      method: method ?? (data === undefined ? 'GET' : 'POST'),
      headers: { 'Content-Type': 'application/json' },
      data: data === undefined ? undefined : JSON.stringify(data),
    })
    assert.ok(res.ok(), `${method ?? 'POST'} ${path} -> ${res.status()} ${await res.text()}`)
    return res.json()
  }
  const inboxPage = await api('inbox?status=all&space=owner&limit=50')
  let captured = null
  for (const it of inboxPage.items) {
    const detail = await api('inbox/' + it.id)
    if (String(detail.content || '').includes(capturedText)) { captured = detail; break }
  }
  assert.ok(captured, 'captured inbox item found')
  const converted = await api(`inbox/${captured.id}/convert`, { version: captured.version, targetKind: 'task', title: key + '-task' }, undefined)
  assert.ok(converted.taskId, 'converted to task')
  const taskBefore = await api('tasks/' + converted.taskId)
  await api(`tasks/${converted.taskId}/submit`, { version: taskBefore.version, summary: 'P3 synthetic delivery' })
  assert.equal((await api('tasks/' + converted.taskId)).status, 'in_review')
  assert.deepEqual(await api('tasks/workflow-complete'), { completed: true })

  // 新浏览器上下文（无任何本地偏好）：完成后默认收起教程，但按钮仍可打开
  const fresh = await browser.newContext({ viewport: { width: 1280, height: 860 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  const freshPage = await fresh.newPage()
  const freshErrors = []
  freshPage.on('pageerror', (e) => freshErrors.push(e.message))
  await login(freshPage, BASE, { pin: false })
  // 新上下文无任何本地偏好，并直接读取真实 /api/tasks/workflow-complete
  await freshPage.goto(BASE + '/today')
  await freshPage.getByRole('button', { name: '查看示例' }).waitFor()
  await freshPage.locator('.today-guide').waitFor({ state: 'detached' })
  assert.equal(await freshPage.evaluate(() => localStorage.getItem('pinboard-workflow-done')), '1')
  // 仍可手动打开，并且刷新后保持用户显式展开的偏好
  await freshPage.getByRole('button', { name: '查看示例' }).click()
  await freshPage.locator('.today-guide').waitFor()
  await freshPage.reload()
  await freshPage.locator('.today-guide').waitFor()
  await freshPage.getByRole('button', { name: '跳过示例' }).waitFor()
  // 手动收起后刷新保持收起，可再次打开；且 workflow-complete 已完成后不再重复轮询该接口
  await freshPage.locator('.today-guide').getByRole('button', { name: '收起' }).click()
  await freshPage.locator('.today-guide').waitFor({ state: 'detached' })
  let workflowCalls = 0
  await freshPage.route('**/api/tasks/workflow-complete', (route) => { workflowCalls += 1; return route.continue() })
  await freshPage.reload()
  await freshPage.getByRole('button', { name: '查看示例' }).waitFor()
  assert.equal(workflowCalls, 0, 'completed workflow must not keep polling /api/tasks/workflow-complete')
  await freshPage.getByRole('button', { name: '查看示例' }).click()
  await freshPage.locator('.today-guide').waitFor()
  await shot(freshPage, 'p3-today-guide-reopened.png')
  assert.deepEqual(freshErrors, [])
  await fresh.close()
  assert.deepEqual(errors, [], 'browser page errors: ' + errors.join('; '))
  console.log('[e2e-issue635-p3] ALL CHECKS PASSED (contrast light/dark/mobile + tutorial auto-collapse/reopen)')
} finally {
  await browser.close()
}
