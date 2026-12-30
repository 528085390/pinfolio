import { BASE } from './env.mjs'
import { CHROME as exe } from '../tools/chrome-path.mjs';
import { login } from './login.mjs'
import { chromium } from 'playwright-core'
const B = BASE
const browser = await chromium.launch({ executablePath: exe })
const page = await (await browser.newContext({ viewport: { width: 1440, height: 950 }, deviceScaleFactor: 1.5, locale: 'zh-CN' })).newPage()
const errors = []
const httpIssues = []
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message))
page.on('console', (m) => {
  if (m.type() !== 'error') return
  const text = m.text()
  if (/^Failed to load resource/.test(text)) return // 资源加载噪声：静态 4xx 由 response 采集记账，不当失败
  errors.push('console: ' + text)
})
page.on('dialog', (d) => d.accept())
page.on('response', (r) => {
  const status = r.status()
  if (status < 400) return
  let p
  try { p = new URL(r.url()).pathname } catch { p = r.url() }
  httpIssues.push(status + ' ' + r.request().method() + ' ' + p)
})
const results = []
const ok = (name, cond, extra) => results.push((cond ? 'PASS ' : 'FAIL ') + name + (cond || !extra ? '' : '  → ' + extra))

const path = () => new URL(page.url()).pathname
const onAssets = () => page.locator('.stat-label', { hasText: '资产总数' }).count().then((n) => n > 0)
// 观测页有两副面孔：接了 Kuma 是观测台，没接是引导卡（CI 里没有 Kuma）。两者都渲染 .page-monitors。
const onMonitors = () => page.locator('.page-monitors').count().then((n) => n > 0)
const onNotes = () => page.locator('.composer').count().then((n) => n > 0)
const onSettings = () => page.locator('.section-title', { hasText: '自定义资产字段' }).count().then((n) => n > 0)
const activeNav = () => page.locator('.nav-item.active .nav-label').first().innerText().catch(() => '')

async function step(name, fn) {
  try { await fn() } catch (e) { results.push('FAIL ' + name + ' 异常: ' + e.message) }
}

async function nav(label) {
  await page.locator('.nav-item', { hasText: label }).first().click()
  await page.waitForTimeout(400)
}

try {
  // ---- 1. 根路径归一到 /today，且仍停在今天 ----
  await login(page)
  await page.goto(B + '/', { waitUntil: 'networkidle' })
  await page.waitForTimeout(300)
  ok('/ 归一成 /today', path() === '/today', path())
  ok('/ 落在今天页', await page.locator('.today-page').isVisible())
  ok('标题带页面名', (await page.title()).includes('今天'), await page.title())

  // ---- 2. 点侧栏 → URL 跟着变 ----
  await step('点资产', () => nav('资产'))
  ok('点资产后 URL=/assets', path() === '/assets', path())
  ok('点资产后渲染资产页', await onAssets())
  ok('资产显示到期范围', await page.getByText(/到期统计排除退役资产/).isVisible())
  ok('资产页标题', (await page.title()).includes('资产'), await page.title())

  // ---- 3. 刷新后仍停在资产 ----
  await page.reload({ waitUntil: 'networkidle' })
  await page.waitForTimeout(400)
  ok('刷新后 URL 仍是 /assets', path() === '/assets', path())
  ok('刷新后仍渲染资产页', await onAssets())
  ok('刷新后侧栏高亮资产', (await activeNav()) === '资产', await activeNav())

  // ---- 4. 观测页同理 ----
  await step('点观测', () => nav('观测'))
  ok('点观测后 URL=/monitors', path() === '/monitors', path())
  await page.reload({ waitUntil: 'networkidle' })
  await page.waitForTimeout(600)
  ok('刷新后仍渲染观测页', await onMonitors())
  ok('刷新后侧栏高亮观测', (await activeNav()) === '观测', await activeNav())

  // ---- 5. 直接打开 /monitors（深链）----
  await login(page)
  await page.goto(B + '/monitors', { waitUntil: 'networkidle' })
  await page.waitForTimeout(600)
  ok('深链 /monitors 直接进观测页', await onMonitors())
  ok('深链后侧栏高亮观测', (await activeNav()) === '观测', await activeNav())

  // ---- 6. 设置页 ----
  await step('点设置', () => nav('设置'))
  ok('点设置后 URL=/settings', path() === '/settings', path())
  await page.reload({ waitUntil: 'networkidle' })
  await page.waitForTimeout(400)
  ok('刷新后仍渲染设置页', await onSettings())

  // ---- 7. 浏览器后退 ----
  await step('后退', async () => { await page.goBack(); await page.waitForTimeout(500) })
  ok('后退回到 /monitors', path() === '/monitors', path())
  ok('后退后渲染观测页', await onMonitors())

  // ---- 8. 未知路径归一到便签 ----
  await login(page)
  await page.goto(B + '/whatever-xyz', { waitUntil: 'networkidle' })
  await page.waitForTimeout(400)
  ok('未知路径归一成 /notes', path() === '/notes', path())
  ok('未知路径落在便签页', await onNotes())

  // ---- 9. 便签 → 资产 → 刷新，再点便签回来 ----
  await step('回便签', () => nav('便签'))
  ok('点便签后 URL=/notes', path() === '/notes', path())
  await page.reload({ waitUntil: 'networkidle' })
  await page.waitForTimeout(400)
  ok('刷新后仍在便签', await onNotes())

  await step('命令面板', async () => {
    const trigger = page.locator('button[title="快速搜索 / 命令"]')
    await trigger.focus()
    await page.keyboard.press('Control+k')
    const input = page.locator('.palette-input')
    await input.waitFor()
    let release
    const delayed = new Promise((resolve) => { release = resolve })
    const queries = []
    let attempts = 0
    const mailCalls = []
    const folder = '归档/2026 & A'
    const slow = r => r.url().endsWith('/api/search/query') && r.postDataJSON().q === 'slow'
    await page.route('**/api/search/query', async route => {
      const body = route.request().postDataJSON()
      const { q, cursor, scopes } = body
      if (q === 'slow') await delayed
      if (q === 'error' && ++attempts === 1) return route.abort()
      const groups = []
      if (q === 'error') groups.push({ scope: 'notes', nextCursor: null,
        items: [{ kind: 'note', id: 3, label: 'retry-ok' }] })
      if (q === 'slow') groups.push({ scope: 'assets', items: [{ kind: 'asset', id: 1, label: 'old' }], nextCursor: null })
      if (q === 'pages') {
        if (!cursor || cursor === 'n') groups.push({ scope: 'notes', nextCursor: cursor ? null : 'n',
          items: [{ kind: 'note', id: cursor ? 1 : 2, label: cursor ? 'note-two' : 'note-one' }] })
        if (!cursor || cursor === 'a') groups.push({ scope: 'assets', nextCursor: cursor ? null : 'a',
          items: [{ kind: 'asset', id: cursor ? 1 : 2, label: cursor ? 'asset-two' : 'asset-one' }] })
        if (scopes?.includes('mail')) groups.push({ scope: 'mail', nextCursor: null,
          items: [{ kind: 'mail', accountId: 7, folder, uid: 301, label: 'mail-301' }] })
      }
      return route.fulfill({ json: { groups } })
    })
    const record = r => { if (r.url().endsWith('/api/search/query')) queries.push(r.postDataJSON()) }
    page.on('request', record)
    const started = page.waitForRequest(slow)
    await input.pressSequentially('slow')
    await started
    ok('连续输入只发末次请求，默认不搜邮件', queries.length === 1 && !queries[0].scopes)
    await input.fill('none')
    await page.getByText('没有找到「none」').waitFor()
    const done = page.waitForResponse(r => slow(r.request()))
    release()
    await done
    await page.waitForTimeout(100)
    ok('旧响应不覆盖新查询', await page.getByText('没有找到「none」').isVisible())
    await page.locator('.palette-mail input').check()
    await input.fill('error')
    await page.getByText('搜索失败，请稍后重试').waitFor()
    await page.getByRole('button', { name: '重试', exact: true }).click()
    await page.getByText('retry-ok').waitFor()
    ok('首屏重试保留查询词和范围，成功后恢复输入焦点', attempts === 2 && queries.at(-1).scopes?.includes('mail') &&
      JSON.stringify(queries.at(-1)) === JSON.stringify(queries.at(-2)) &&
      await input.inputValue() === 'error' && await input.evaluate(el => el === document.activeElement))
    await input.fill(' ')
    await page.locator('.palette-item').first().waitFor()
    await input.press('Escape')
    ok('Esc 恢复触发焦点', await trigger.evaluate((el) => document.activeElement === el))

    await page.keyboard.press('Control+k')
    await input.fill('pages')
    await page.getByText('加载更多便签').click()
    await page.getByText('note-two').waitFor()
    await page.getByText('加载更多资产').click()
    await page.getByText('asset-two').waitFor()
    ok('各组独立续页并保留首屏', await page.locator('.palette-item').count() === 4 &&
      JSON.stringify(queries.slice(-2).map(b => [b.cursor, ...b.scopes])) === '[["n","notes"],["a","assets"]]')
    await page.route('**/api/mail/**', route => {
      const req = route.request()
      const url = new URL(req.url())
      mailCalls.push({ method: req.method(), url })
      const payload = {
        accounts: { accounts: [{ id: 7, label: 'Demo', enabled: 1, email: 'demo@example.invalid' }] },
        folders: { folders: [{ path: 'INBOX', name: 'Inbox' }] },
        messages: { items: [], total: 0, unseen: 0, hasMore: false },
        message: { subject: 'mail-301', text: 'target-body', to: [], cc: [], attachments: [], date: '2026-01-01' },
      }
      return route.fulfill({ json: payload[url.pathname.split('/').pop()] ?? {} })
    })
    await page.locator('.palette-mail input').check()
    await page.getByText('mail-301').waitFor()
    ok('显式勾选邮件仅搜索索引', queries.at(-1).scopes.includes('mail') && !mailCalls.length)
    await page.getByText('mail-301').click()
    await page.getByText('target-body').waitFor()
    const message = mailCalls.find(c => c.url.pathname === '/api/mail/message').url.searchParams
    ok('第一页没有目标仍按账号、文件夹、UID 只读定位', path() === '/mail' &&
      message.get('account') === '7' && message.get('folder') === folder && message.get('uid') === '301' &&
      mailCalls.every(c => c.method === 'GET'))
    const folderSelect = page.locator('.mail-folder select')
    await folderSelect.locator('option[value="INBOX"]').waitFor({ state: 'attached' })
    ok('同步列表缺失目标文件夹时仍显示当前定位', await folderSelect.inputValue() === folder)
    const inbox = page.waitForResponse(r => r.url().includes('/api/mail/messages?') &&
      new URL(r.url()).searchParams.get('folder') === 'INBOX')
    await folderSelect.selectOption('INBOX')
    await inbox
    ok('切回收件箱后移除搜索补入的文件夹', await folderSelect.inputValue() === 'INBOX' &&
      await folderSelect.locator('option').count() === 1)
    page.off('request', record)
    await page.unroute('**/api/mail/**')
    await page.unroute('**/api/search/query')
  })

  await step('部署复制', async () => {
    await page.route('**/api/services', (route) => route.fulfill({ json: {
      servers: [{ id: 'box', name: 'Box' }],
      services: [{ id: 'app', name: 'Demo', kind: 'project', summary: '' }],
      deploys: [{ server: 'box', service: 'app', path: '/opt/demo', port: '8080', runtime: 'node' }],
    } }))
    await page.goto(B + '/services')
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { value: {
        writeText: async (value) => {
          if (value === '8080') throw new Error('denied')
          window.copied = value
        },
      } })
    })
    await page.locator('.svc-details summary').press('Enter')
    await page.getByRole('button', { name: '复制路径' }).press('Enter')
    await page.getByText('已复制', { exact: true }).waitFor()
    ok('只复制当前路径', await page.evaluate(() => window.copied === '/opt/demo'))
    await page.getByRole('button', { name: '复制端口' }).press('Space')
    await page.getByText('复制失败，请手动选择文本').waitFor()
    ok('端口复制失败仍可选', await page.locator('.svc-copy code').last().evaluate((el) =>
      el.textContent === '8080' && getComputedStyle(el).userSelect === 'text'))
  })
  await page.goto(B + '/backup', { waitUntil: 'networkidle' })
  ok('备份说明分开提示台账与桶', await page.getByText(/有效服务部署台账（data\/services\.json）.*对象存储附件不在包里/).isVisible())
  await step('SQLite 恢复提示', async () => {
    const name = 'pinfolio-20261226-0300.tar.gz'
    const mtime = '2026-12-26T03:00:00Z'
    await page.route('**/api/backup', route => route.fulfill({ json: {
      backend: 'sqlite', capabilities: { remote: true },
      local: { enabled: true, count: 2, files: [name, 'pinfolio-pg-sample.tar.gz'].map(name => ({ name, mtime, size: 123 })) },
      remote: { enabled: false },
    } }))
    await page.route('**/api/backup/local/*/manifest', route => route.fulfill({ json: {
      createdAt: mtime, members: [{ name: 'pinboard.db', size: 123, sha256: '0'.repeat(64) }],
    } }))
    await page.reload({ waitUntil: 'networkidle' })
    const command = 'pnpm restore -- --backup data/backups/' + name + ' --target data-restored --data-dir'
    const button = page.getByRole('button', { name: /SQLite 恢复命令/ })
    ok('未打开清单前不按文件名推测恢复命令', await button.count() === 0)
    await page.getByRole('row').filter({ hasText: name }).getByRole('button', { name: '清单' }).click()
    ok('SQLite 清单提供可运行目录命令且提示隔离登录读回', await button.isVisible() && await page.locator('.bk-restore-row code').textContent() === command &&
      await page.getByText(/PINBOARD_DATA.*隔离启动并登录/).isVisible() &&
      await page.getByText(/--data-dir.*仅校验解包到暂存目录/).isVisible())
  })

  ok('无 console / page 错误', errors.length === 0, errors.join(' | '))
  const isApi5xx = (h) => /^5\d\d \S+ \/api\//.test(h)
  const apiFails = [...new Set(httpIssues.filter(isApi5xx))]
  ok('无 /api 5xx', apiFails.length === 0, apiFails.join(' | '))
  const noise = [...new Set(httpIssues.filter((h) => !isApi5xx(h)))]
  if (noise.length) console.log('HTTP 非 2xx/3xx（只记账，不计失败）: ' + noise.join(' | '))
} catch (e) {
  results.push('FAIL 整体异常: ' + e.message)
} finally {
  await browser.close()
}
console.log(results.join('\n'))
const failed = results.filter((r) => r.startsWith('FAIL')).length
console.log('\n' + (results.length - failed) + ' passed, ' + failed + ' failed, total ' + results.length)
process.exit(failed ? 1 : 0)
