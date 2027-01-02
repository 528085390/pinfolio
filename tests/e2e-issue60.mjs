// e2e-issue60.mjs — Pinfolio Issue #60 验收
// 验证 Settings → Data export 与 System status 文案一致：
// - 真实 SQLite 隔离后端：桌面 1280x860 与窄屏 390x844、中英文下两卡引擎一致、说明准确、无溢出
// - 导出 JSON 契约不变，下载内容包含合成数据且不含敏感信息
// - 模拟 postgresql（含敏感字段注入防护）与 unknown 响应下的前端文案与一致性（真实 PG17 后端由 tests/unit/issue60-pg.test.mts 覆盖）
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { CHROME } from '../tools/chrome-path.mjs'
import { BASE } from './env.mjs'
import { login } from './login.mjs'

const SHOTS_DIR = process.env.ISSUE60_SHOTS_DIR?.trim() || ''
const CJK = /[\u3400-\u9fff]/
const errors = []

function maybeShotDir() {
  if (SHOTS_DIR) mkdirSync(SHOTS_DIR, { recursive: true })
}

async function assertNoOverflow(page, label) {
  const bad = await page.evaluate(() => {
    const nodes = [
      document.documentElement,
      ...document.querySelectorAll('.page-settings, [data-testid="settings-data-card"], #sec-system .card'),
    ]
    return nodes
      .filter((n) => n.scrollWidth > n.clientWidth + 2 || n.getBoundingClientRect().right > innerWidth + 2)
      .map((n) => n.getAttribute('data-testid') || n.className || n.tagName)
  })
  assert.deepEqual(bad, [], `overflow at ${label}: ${bad.join(', ')}`)
}

async function setUiLocale(page, locale) {
  await page.evaluate((loc) => localStorage.setItem('pinboard-locale', loc), locale)
  await page.reload({ waitUntil: 'networkidle' })
  await page.locator('[data-testid="settings-data-card"]').waitFor()
  await page.locator('[data-testid="system-status-database"]').waitFor()
}

async function shot(page, name) {
  if (!SHOTS_DIR) return
  await page.locator('#sec-data').scrollIntoViewIfNeeded()
  await page.waitForTimeout(150)
  await page.screenshot({ path: join(SHOTS_DIR, name) })
}

async function shotSystem(page, name) {
  if (!SHOTS_DIR) return
  await page.locator('#sec-system').scrollIntoViewIfNeeded()
  await page.waitForTimeout(150)
  await page.screenshot({ path: join(SHOTS_DIR, name) })
}

async function main() {
  maybeShotDir()
  const browser = await chromium.launch({ executablePath: CHROME })
  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 860 },
      locale: 'zh-CN',
      reducedMotion: 'reduce',
      acceptDownloads: true,
    })
    const page = await context.newPage()
    page.setDefaultTimeout(12000)
    page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()) })
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message))

    await login(page, BASE, { pin: false })

    // 创建合成数据（绝不使用真实用户数据）
    const marker = 'Issue60-synthetic-' + Date.now()
    const created = await page.request.post(BASE + '/api/notes', {
      headers: { 'Content-Type': 'application/json' },
      data: JSON.stringify({ content: '# ' + marker + '\n\nSynthetic note for JSON export verification.' }),
    })
    assert.equal(created.status(), 201)

    // 1. 真实 SQLite 后端：中文桌面 + 校验 /api/system/status 无敏感连接信息
    const liveStatusRes = await page.request.get(BASE + '/api/system/status')
    assert.equal(liveStatusRes.status(), 200)
    const liveStatus = await liveStatusRes.json()
    assert.equal(liveStatus.database, 'sqlite')
    assert.equal(liveStatus.storage?.engine, 'sqlite')
    assert.equal(liveStatus.storage?.localFile, 'data/pinboard.db')
    const liveStatusRaw = JSON.stringify(liveStatus)
    assert.doesNotMatch(liveStatusRaw, /postgres(?:ql)?:\/\//i)
    assert.doesNotMatch(liveStatusRaw, /(?:^|["\s])(?:[A-Za-z]:\\|\/(?:home|Users|srv|var|tmp)\/)/)

    await page.goto(BASE + '/settings', { waitUntil: 'networkidle' })
    await page.locator('[data-testid="settings-data-card"]').waitFor()
    await page.locator('[data-testid="system-status-database"]').waitFor()

    const dataEngineZh = (await page.locator('[data-testid="data-card-engine"]').textContent())?.trim()
    const sysEngineZh = (await page.locator('[data-testid="system-status-database"]').textContent())?.trim()
    assert.equal(dataEngineZh, 'sqlite')
    assert.equal(sysEngineZh, 'sqlite')
    const dataTextZh = (await page.locator('[data-testid="settings-data-card"]').textContent()) || ''
    assert.match(dataTextZh, /data\/pinboard\.db/)
    assert.match(dataTextZh, /SQLite/)
    assert.match(dataTextZh, /逻辑数据子集/)
    assert.match(dataTextZh, /备份/)
    assert.doesNotMatch(dataTextZh, /postgres(?:ql)?:\/\//i)
    await assertNoOverflow(page, 'sqlite zh 1280x860')
    await shot(page, 'issue60-sqlite-zh-desktop.png')
    await shotSystem(page, 'issue60-sqlite-zh-system-desktop.png')

    // 2. JSON 导出契约不变（真实下载校验）
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('[data-testid="settings-data-card"]').getByRole('button', { name: /导出 JSON/ }).click(),
    ])
    assert.match(download.suggestedFilename(), /^pinboard-\d{4}-\d{2}-\d{2}\.json$/)
    const dlPath = await download.path()
    assert.ok(dlPath, 'expected downloaded file path')
    const exported = JSON.parse(readFileSync(dlPath, 'utf8'))
    assert.equal(exported.app, 'pinboard')
    assert.equal(typeof exported.exportedAt, 'string')
    assert.ok(Array.isArray(exported.notes))
    assert.ok(Array.isArray(exported.assets))
    assert.ok(Array.isArray(exported.tags))
    assert.ok(Array.isArray(exported.fields))
    assert.ok(exported.notes.some((n) => String(n.content).includes(marker)))
    const exportedRaw = JSON.stringify(exported)
    assert.doesNotMatch(exportedRaw, /postgres(?:ql)?:\/\//i)
    assert.doesNotMatch(exportedRaw, /"password"\s*:|"connectionString"\s*:|"dsn"\s*:/i)

    // 3. 真实 SQLite 后端：英文桌面
    await setUiLocale(page, 'en')
    const dataEngineEn = (await page.locator('[data-testid="data-card-engine"]').textContent())?.trim()
    const sysEngineEn = (await page.locator('[data-testid="system-status-database"]').textContent())?.trim()
    assert.equal(dataEngineEn, 'sqlite')
    assert.equal(sysEngineEn, 'sqlite')
    const dataTextEn = (await page.locator('[data-testid="settings-data-card"]').textContent()) || ''
    assert.match(dataTextEn, /data\/pinboard\.db/)
    assert.match(dataTextEn, /SQLite/)
    assert.match(dataTextEn, /logical subset/i)
    assert.match(dataTextEn, /Backups/i)
    assert.equal(CJK.test(dataTextEn), false, 'English DataCard must not contain CJK: ' + dataTextEn)
    await assertNoOverflow(page, 'sqlite en 1280x860')
    await shot(page, 'issue60-sqlite-en-desktop.png')

    // 4. 真实 SQLite 后端：窄屏 390x844（中英文）
    await page.setViewportSize({ width: 390, height: 844 })
    await page.waitForTimeout(150)
    await assertNoOverflow(page, 'sqlite en 390x844')
    await shot(page, 'issue60-sqlite-en-mobile.png')

    await setUiLocale(page, 'zh')
    await page.waitForTimeout(150)
    await assertNoOverflow(page, 'sqlite zh 390x844')
    await shot(page, 'issue60-sqlite-zh-mobile.png')

    // 5. 模拟 PostgreSQL 响应（仅验证前端渲染与防篡改；真实 PG17 后端由 tests/unit/issue60-pg.test.mts 验证）
    await page.setViewportSize({ width: 1280, height: 860 })
    const pgStatusMock = {
      version: '0.16.3',
      commit: 'test',
      schemaVersion: '0014_synthetic',
      database: 'postgresql',
      storage: {
        engine: 'postgresql',
        localFile: '/secret/abs/path/pinboard.db',
        jsonExportScope: 'logical-subset',
        backupMethods: ['json-export', 'pg-logical-backup', 'database-backup'],
      },
      buildTime: null,
      nodeVersion: 'v24.0.0',
      uptimeSec: 120,
      instanceId: 'synthetic-pg-ui',
      pool: { totalCount: 2, idleCount: 2, waitingCount: 0 },
      lastBackup: null,
      alerts: [],
      jobSummary: { total: 0, running: 0, failed: 0 },
    }
    await page.route('**/api/system/status', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(pgStatusMock) }),
    )

    await setUiLocale(page, 'zh')
    assert.equal((await page.locator('[data-testid="data-card-engine"]').textContent())?.trim(), 'postgresql')
    assert.equal((await page.locator('[data-testid="system-status-database"]').textContent())?.trim(), 'postgresql')
    const pgZh = (await page.locator('[data-testid="settings-data-card"]').textContent()) || ''
    assert.match(pgZh, /PostgreSQL/)
    assert.doesNotMatch(pgZh, /SQLite/i)
    assert.doesNotMatch(pgZh, /pinboard\.db/i)
    assert.equal(pgZh.includes('/secret/abs/path'), false)
    assert.match(pgZh, /恢复路径/)
    await assertNoOverflow(page, 'pg-mock zh 1280x860')
    await shot(page, 'issue60-pg-ui-zh-desktop.png')

    await setUiLocale(page, 'en')
    assert.equal((await page.locator('[data-testid="data-card-engine"]').textContent())?.trim(), 'postgresql')
    assert.equal((await page.locator('[data-testid="system-status-database"]').textContent())?.trim(), 'postgresql')
    const pgEn = (await page.locator('[data-testid="settings-data-card"]').textContent()) || ''
    assert.match(pgEn, /PostgreSQL/)
    assert.doesNotMatch(pgEn, /SQLite/i)
    assert.doesNotMatch(pgEn, /pinboard\.db/i)
    assert.equal(pgEn.includes('/secret/abs/path'), false)
    assert.match(pgEn, /restore path/i)
    assert.equal(CJK.test(pgEn), false, 'English PG DataCard must not contain CJK: ' + pgEn)
    await assertNoOverflow(page, 'pg-mock en 1280x860')
    await shot(page, 'issue60-pg-ui-en-desktop.png')
    await shotSystem(page, 'issue60-pg-ui-en-system-desktop.png')

    // 5b. 模拟 PostgreSQL 窄屏 390x844（中英文）
    await page.setViewportSize({ width: 390, height: 844 })
    await page.waitForTimeout(150)
    await assertNoOverflow(page, 'pg-mock en 390x844')
    await setUiLocale(page, 'zh')
    await page.waitForTimeout(150)
    await assertNoOverflow(page, 'pg-mock zh 390x844')

    // 5c. 模拟 database 与 storage.engine 冲突：两张卡片统一降级为未知，避免自相矛盾
    await page.setViewportSize({ width: 1280, height: 860 })
    await page.unroute('**/api/system/status')
    const conflictMock = {
      ...pgStatusMock,
      database: 'postgresql',
      storage: {
        engine: 'sqlite',
        localFile: 'data/pinboard.db',
        jsonExportScope: 'logical-subset',
        backupMethods: ['json-export', 'sqlite-backup'],
      },
    }
    await page.route('**/api/system/status', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(conflictMock) }),
    )
    await setUiLocale(page, 'zh')
    assert.equal((await page.locator('[data-testid="data-card-engine"]').textContent())?.trim(), '未知')
    assert.equal((await page.locator('[data-testid="system-status-database"]').textContent())?.trim(), '未知')
    const conflictZh = (await page.locator('[data-testid="settings-data-card"]').textContent()) || ''
    assert.doesNotMatch(conflictZh, /SQLite/i)
    assert.doesNotMatch(conflictZh, /PostgreSQL/i)
    assert.doesNotMatch(conflictZh, /pinboard\.db/i)

    // 6. 模拟 unknown / 异常引擎响应：中性说明，不编造引擎，不回显原始敏感值
    await page.unroute('**/api/system/status')
    const unknownMock = {
      ...pgStatusMock,
      database: 'postgres://leaked_user:leaked_pass@secret-host:5432/secret_db',
      storage: undefined,
      pool: null,
    }
    await page.route('**/api/system/status', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(unknownMock) }),
    )

    await setUiLocale(page, 'zh')
    assert.equal((await page.locator('[data-testid="data-card-engine"]').textContent())?.trim(), '未知')
    assert.equal((await page.locator('[data-testid="system-status-database"]').textContent())?.trim(), '未知')
    const unkZh = (await page.locator('[data-testid="settings-data-card"]').textContent()) || ''
    assert.doesNotMatch(unkZh, /SQLite/i)
    assert.doesNotMatch(unkZh, /PostgreSQL/i)
    assert.doesNotMatch(unkZh, /pinboard\.db/i)
    assert.equal(unkZh.includes('leaked_pass'), false)
    assert.equal(unkZh.includes('secret-host'), false)

    await setUiLocale(page, 'en')
    assert.equal((await page.locator('[data-testid="data-card-engine"]').textContent())?.trim(), 'Unknown')
    assert.equal((await page.locator('[data-testid="system-status-database"]').textContent())?.trim(), 'Unknown')
    const unkEn = (await page.locator('[data-testid="settings-data-card"]').textContent()) || ''
    assert.doesNotMatch(unkEn, /SQLite/i)
    assert.doesNotMatch(unkEn, /PostgreSQL/i)
    assert.doesNotMatch(unkEn, /pinboard\.db/i)
    assert.equal(unkEn.includes('leaked_pass'), false)
    assert.equal(CJK.test(unkEn), false)

    await page.setViewportSize({ width: 390, height: 844 })
    await page.waitForTimeout(150)
    await assertNoOverflow(page, 'unknown en 390x844')

    assert.deepEqual(errors, [], 'browser errors: ' + errors.join('; '))
    console.log('[e2e-issue60] ALL CHECKS PASSED (sqlite real + export + zh/en + desktop/mobile + pg/conflict/unknown UI states)')
  } finally {
    await browser.close()
  }
}

await main()
