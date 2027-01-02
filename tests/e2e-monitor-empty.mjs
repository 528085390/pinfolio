// 内化观测引擎后，新安装/空库时观测台原生可用，没有观测项时显示空状态，不报错、也不空白。
// CI 里自己起一个全新数据目录的实例（不碰真实库、也不碰 runner 那个隔离实例），
// 断言：/api/monitors/meta → configured=true；/monitors 渲染空状态；其余各页不受影响。
import { execFileSync, spawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { CHROME as exe } from '../tools/chrome-path.mjs'
import { login } from './login.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const PASSWORD = 'e2e-password'
const results = []
const ok = (name, cond, extra) => results.push((cond ? 'PASS ' : 'FAIL ') + name + (cond || !extra ? '' : '  → ' + extra))

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}

function tailLog(file) {
  try {
    return readFileSync(file, 'utf8').trimEnd().split('\n').slice(-15).join('\n')
  } catch {
    return '(没有日志)'
  }
}

async function waitHealth(base, child, logPath, timeoutMs = 90000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (child.exitCode !== null) throw new Error('实例退出（exit ' + child.exitCode + '）：\n' + tailLog(logPath))
    try {
      const r = await fetch(base + '/api/health', { signal: AbortSignal.timeout(2000) })
      if (r.ok) return
    } catch {
      // 还没起来
    }
    await new Promise((r) => setTimeout(r, 300))
  }
  throw new Error('等不到 ' + base + '/api/health：\n' + tailLog(logPath))
}

const dataDir = join(tmpdir(), 'pinfolio-e2e-empty-' + Date.now())
mkdirSync(dataDir, { recursive: true })
const port = await freePort()
const logPath = join(dataDir, 'server.log')
const fd = openSync(logPath, 'a')
const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
  cwd: ROOT,
  env: {
    ...process.env,
    PINBOARD_DATA: dataDir,
    // 此独立实例用自己的 /api/health 试测，只在该子进程放行回环。
    PINFOLIO_PROBE_ALLOWLIST: '127.0.0.1',
    MONITOR_SNAPSHOT: join(dataDir, 'monitor-snapshot.md'),
    PINBOARD_TEST_MODE: '1',
    PORT: String(port),
    HOST: '127.0.0.1',
    PINBOARD_PASSWORD: PASSWORD,
    PINBOARD_TOKEN: '',
    KUMA_DIR: join(dataDir, 'no-kuma'),
    KUMA_DB_PATH: join(dataDir, 'no-kuma.db'),
    KUMA_URL: '',
    KUMA_PASS: '',
    KUMA_SLUG: 'no-such-slug-e2e',
    BACKUP: '0',
    TRUST_PROXY: '',
    E2E_BASE: '',
    MAIL_E2E_BASE: '',
  },
  stdio: ['ignore', fd, fd],
  windowsHide: true,
})
closeSync(fd)
const base = 'http://127.0.0.1:' + port

let browser = null
let page = null
let errors = []
try {
  await waitHealth(base, child, logPath)

  browser = await chromium.launch({ executablePath: exe })
  page = await (await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN' })).newPage()
  errors = []
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message))
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()) })

  await login(page, base, { pin: false })
  // 用页面自己的 fetch 拿（带登录 cookie），免得另配 token
  const meta = await page.evaluate(async () => (await fetch('/api/monitors/meta')).json())
  ok('meta.configured = true', meta.configured === true, JSON.stringify(meta))
  ok('meta.flavor = fork', meta.flavor === 'fork', String(meta.flavor))

  await page.goto(base + '/monitors', { waitUntil: 'networkidle' })
  await page.waitForSelector('.page-monitors .empty-title', { timeout: 20000 })
  ok('观测页渲染空状态', (await page.locator('.empty').count()) >= 1)
  ok('空状态说明没有观测项', (await page.locator('.empty').innerText()).includes('没有匹配的观测项'))
  ok('页面标题仍是观测', (await page.title()).includes('观测'), await page.title())
  ok('侧栏仍可点（其余六页不受影响）', (await page.locator('.nav-item').count()) >= 6)
  const button = name => page.getByRole('button', { name, exact: true })
  await button('新建').click()
  const drawer = page.getByRole('dialog')
  await drawer.locator('input[name=url]').fill(base + '/api/health')
  await button('试测').click()
  await drawer.locator('.monitor-preview .ok').waitFor()
  ok('HTTP 试测不建项', await page.evaluate(async () => (await (await fetch('/api/monitors')).json()).summary.total === 0))
  await button('Push').click()
  await drawer.locator('input[name=name]').fill('F3 job')
  await button('创建观测项').click()
  await drawer.getByText('仅此一次显示，关闭后无法再次查看').waitFor()
  ok('一次性 URL 与 curl', await drawer.locator('.push-credentials code').count() === 2)
  await drawer.locator('.drawer-foot').getByText('关闭').click()
  await page.locator('.monitor-card .push-deadline[data-state=waiting_first]').waitFor()
  ok('关闭后移除凭据，待首报', await page.locator('.push-credentials').count() === 0)
  // 仅在本脚本的临时库中调整起点，调用真实仓储扫描，避免依赖测试模式的周期任务。
  execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite'
    import { MonitorStore } from './server/contexts/monitoring/infrastructure/sqlite-monitor-repository.ts'
    const db = new DatabaseSync(process.argv[1])
    db.exec("UPDATE push_watch SET armed_at='2020-01-01T00:00:00.000Z'")
    const store = new MonitorStore(db)
    if (store.scanMissing() !== 1 || store.scanMissing() !== 0) throw Error('scan')
    store.reconcileIncidents()
    db.close()
  `, join(dataDir, 'pinboard.db')], { cwd: ROOT, windowsHide: true })
  await page.reload({ waitUntil: 'networkidle' })
  await page.locator('.push-banner').waitFor()
  ok('重新打开保留断报提示和卡片状态', await page.locator('.monitor-card .push-deadline[data-state=missing]').count() === 1)
  const up = page.locator('.stat-strip button').filter({ hasText: '正常' })
  const down = page.locator('.stat-strip button').filter({ hasText: '异常' })
  ok('断报只计入异常', await up.locator('.stat-value').innerText() === '0个' &&
    await down.locator('.stat-value').innerText() === '1个')
  await up.click()
  ok('正常筛选排除断报', await page.locator('.monitor-card').count() === 0)
  await down.click()
  ok('异常筛选包含断报', await page.locator('.monitor-card.down .push-deadline[data-state=missing]').count() === 1)
  await down.click()
  await page.locator('.push-banner button').click()
  await drawer.getByRole('button', { name: '故障记录' }).click()
  await button('未结束').click()
  await page.locator('.incident-row').click()
  await button('生成复盘草稿').click()
  const draft = drawer.getByRole('textbox', { name: '复盘草稿' })
  const initial = await draft.inputValue()
  ok('断报复盘不带 URL 或令牌', initial.includes('Push 断报') && !/pb_push_|https?:/.test(initial))
  await draft.fill(initial + '检查定时任务')
  await button('保存复盘便签').click()
  await drawer.locator('article').getByText('检查定时任务', { exact: false }).waitFor()
  const noteLink = await drawer.locator('article strong').innerText()
  await page.keyboard.press('Escape')
  await page.reload({ waitUntil: 'networkidle' })
  await page.locator('.incident-tabs').getByText('故障记录').click()
  await page.locator('.incident-row').click()
  ok('刷新后保留故障与复盘便签回链', noteLink.includes('#') && await drawer.locator('article strong').innerText() === noteLink)
  await page.keyboard.press('Escape')
  await page.locator('.incident-tabs').getByText('观测项').click()
  await page.locator('.push-banner button').click()
  await drawer.locator('[name=watchEnabled]').uncheck()
  await drawer.locator('.drawer-foot').getByText('保存').click()
  await page.locator('.monitor-card .push-deadline[data-state=off]').waitFor()
  ok('关闭断报提醒清除提示条', await page.locator('.push-banner').count() === 0)
  page.once('dialog', d => d.accept())
  await button('轮换令牌').click()
  await drawer.locator('.push-credentials').waitFor()
  await page.keyboard.press('Escape')
  await drawer.waitFor({ state: 'detached' })
  ok('轮换后关闭即清除凭据', await page.locator('.push-credentials').count() === 0)
  // 真实搜索接口，复用刚创建的观测、故障和复盘便签。
  const search = async term => {
    await page.keyboard.press('Control+k')
    await page.locator('.palette-input').fill(term)
  }
  await search('检查定时任务')
  await page.locator('.palette-item').first().waitFor()
  await page.locator('.palette-input').press('Enter')
  // 未命名便签默认显示脱敏摘要，点击「查看原文」后才渲染完整正文（#635 P2-3）
  await page.locator('.modal').getByRole('button', { name: '查看原文' }).click()
  await page.locator('.modal .note-body', { hasText: '检查定时任务' }).waitFor()
  ok('搜索复盘便签打开原文', new URL(page.url()).pathname === '/notes')
  await page.keyboard.press('Escape')
  await page.locator('.modal').waitFor({ state: 'detached' })
  await search('F3 job')
  await page.locator('.palette-item', { hasText: '故障记录 #' }).click()
  ok('搜索故障直达对应时间线和复盘', await drawer.locator('article strong').innerText() === noteLink)
  await page.keyboard.press('Escape')
  await drawer.waitFor({ state: 'detached' })
  // 在获焦瞬间记录初值，避免事后读取漏掉先显示旧词、再清空新输入的竞态。
  await page.evaluate(() => {
    document.addEventListener('focusin', ({ target }) => {
      if (target.matches('.palette-input')) target.dataset.queryOnFocus = target.value
    }, { once: true })
  })
  await search('F3 job')
  const queryOnFocus = await page.locator('.palette-input').getAttribute('data-query-on-focus')
  ok('同词重搜时面板获焦即为空', queryOnFocus === '', JSON.stringify(queryOnFocus))
  await page.locator('.palette-item-label', { hasText: 'F3 job' }).click()
  await page.locator('.monitor-card.flash').waitFor()
  ok('从故障页搜索定位对应观测项', await page.locator('.monitor-card.flash .asset-name').innerText() === 'F3 job')
  await page.evaluate(() => localStorage.setItem('pinboard-locale', 'en'))
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.reload({ waitUntil: 'networkidle' })
  await button('Incidents').click()
  await button('Closed').click()
  await page.locator('.incident-row').getByText('Watch reset').waitFor()
  ok('英文已结束列表无中文残留', !/[\u4e00-\u9fff]/.test(await page.locator('.incident-desk').innerText()))
  for (const [theme, style, wallpaper] of [['light','paper','off'], ['dark','glass','off'], ['dark','glass','on']]) {
    await page.setViewportSize({ width: 390, height: 844 })
    const fits = await page.locator('.incident-row').evaluate((row, prefs) => {
      Object.assign(document.documentElement.dataset, prefs)
      const rect = row.getBoundingClientRect()
      return rect.right <= innerWidth && row.scrollWidth <= row.clientWidth + 1 &&
        (prefs.wallpaper === 'on' || getComputedStyle(row).backdropFilter === 'none')
    }, { theme, style, wallpaper })
    ok('故障记录窄屏无溢出，非壁纸卡无模糊 ' + theme + '/' + style + '/' + wallpaper, fits)
  }
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.locator('.incident-tabs').getByText('Monitors').click()
  await page.locator('.filters').getByRole('button', { name: 'New', exact: true }).click()
  await drawer.locator('.seg-btn').nth(1).click()
  await drawer.locator('[name=hostname]').fill('127.0.0.1')
  await drawer.locator('[name=port]').fill(String(port))
  await drawer.getByRole('button', { name: 'Test', exact: true }).click()
  await drawer.locator('.monitor-preview .ok').waitFor()
  ok('英文端口试测无中文残留', !/[\u4e00-\u9fff]/.test(await drawer.innerText()))
  await drawer.locator('.seg-btn').last().click()
  for (const [theme, style, wallpaper] of [['light','paper','off'], ['dark','paper','off'], ['dark','glass','on']]) {
    const fits = await drawer.evaluate((el, prefs) => {
      Object.assign(document.documentElement.dataset, prefs)
      const form = el.querySelector('.monitor-create')
      // 全局 motion.css 为退出事件保留 1ms，局部禁用过渡时 transition-property 为 none。
      const style = getComputedStyle(form.querySelector('.seg-btn'))
      return form.scrollWidth <= form.clientWidth + 1 &&
        (style.transitionProperty === 'none' || parseFloat(style.transitionDuration) <= 0.001)
    }, { theme, style, wallpaper })
    ok('英文 Push 表单无溢出、减少动效 ' + theme + '/' + style, fits && !/[\u4e00-\u9fff]/.test(await drawer.innerText()))
  }
  ok('无 console / page 错误', errors.length === 0, errors.join(' | '))
} catch (e) {
  results.push('FAIL 整体异常: ' + e.message)
} finally {
  if (browser) await browser.close()
  if (child.exitCode === null) {
    child.kill()
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 5000)
      child.once('exit', () => { clearTimeout(t); resolve() })
    })
  }
  try {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  } catch (e) {
    console.warn('临时目录没删干净：' + dataDir + '（' + e.message + '）')
  }
}

console.log(results.join('\n'))
const failed = results.filter((r) => r.startsWith('FAIL')).length
console.log('\n' + (results.length - failed) + ' passed, ' + failed + ' failed, total ' + results.length)
process.exit(failed ? 1 : 0)
