// 每个脚本使用独立的空库，避免共享套件中已有的任务影响计数。
import assert from 'node:assert/strict'
import { mkdtempSync, openSync, closeSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { chromium } from 'playwright-core'
import { CHROME } from '../tools/chrome-path.mjs'
import { isolatedEnv } from './isolation.mjs'

const PASSWORD = 'e2e-password'
const freePort = () => new Promise((resolve, reject) => {
  const srv = createServer()
  srv.on('error', reject)
  srv.listen(0, '127.0.0.1', () => {
    const port = srv.address().port
    srv.close(() => resolve(port))
  })
})

export async function withTodayPage(run) {
  const dataDir = mkdtempSync(join(tmpdir(), 'pinfolio-today-'))
  const port = await freePort()
  const logPath = join(dataDir, 'server.log')
  const fd = openSync(logPath, 'a')
  const cleanEnv = { ...process.env }
  delete cleanEnv.PINBOARD_TOKEN
  delete cleanEnv.E2E_BASE
  delete cleanEnv.E2E_ONLY
  delete cleanEnv.ALERT_E2E_BASE
  delete cleanEnv.MAIL_E2E_BASE
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: process.cwd(),
    env: { ...cleanEnv, ...isolatedEnv({ dataDir, port, password: PASSWORD }),
      PINBOARD_METRICS_BASE: 'http://127.0.0.1:' + port + '/', PINFOLIO_PROBE_ALLOWLIST: '127.0.0.1',
      SERVICES_FILE: join(dataDir, 'services.json'),
      MONITOR_ACTIONS: join(dataDir, 'actions.json'),
      MONITOR_SNAPSHOT: join(dataDir, 'monitor-snapshot.md') },
    stdio: ['ignore', fd, fd],
    windowsHide: true,
  })
  closeSync(fd)
  const base = `http://127.0.0.1:${port}`

  const waitHealth = async () => {
    const start = Date.now()
    while (Date.now() - start < 60000) {
      try {
        const r = await fetch(base + '/api/health', { signal: AbortSignal.timeout(2000) })
        if (r.ok) return
      } catch { /* wait */ }
      await new Promise(r => setTimeout(r, 250))
    }
    throw new Error('Server did not become healthy')
  }

  let browser
  try {
    await waitHealth()
    process.env.E2E_BASE = base
    process.env.PINBOARD_PASSWORD = PASSWORD
    const { login } = await import('./login.mjs')
    browser = await chromium.launch({ executablePath: CHROME || undefined, headless: true })
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    page.setDefaultTimeout(12000)
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    await login(page, base, { pin: false })

    const api = async (path, data, method = data ? 'POST' : 'GET', headers = {}) => {
      const res = await page.request.fetch(base + '/api' + path, { method, data, headers })
      assert.ok(res.ok(), `${method} ${path} -> ${res.status()} ${await res.text()}`)
      return res.json()
    }

    const assertNoOverflow = async (label, selectors) => {
      const issues = await page.evaluate(sels => {
        const bad = []
        if (document.documentElement.scrollWidth > window.innerWidth + 1) {
          bad.push(`document(${document.documentElement.scrollWidth}>${window.innerWidth})`)
        }
        for (const sel of sels) {
          for (const el of document.querySelectorAll(sel)) {
            const r = el.getBoundingClientRect()
            if (el.scrollWidth > el.clientWidth + 2) bad.push(`scroll:${sel}`)
            if (r.width > 0 && (r.right > window.innerWidth + 2 || r.left < -2)) bad.push(`clip:${sel}`)
          }
        }
        return bad
      }, selectors)
      assert.deepEqual(issues, [], `Horizontal overflow at ${label}: ${issues.join(', ')}`)
    }

    await run({ page, api, base, dataDir, assertNoOverflow })
    assert.deepEqual(errors, [], 'Unexpected page errors: ' + errors.join('; '))
  } finally {
    if (browser) await browser.close()
    if (child.exitCode === null) {
      child.kill()
      await new Promise(resolve => {
        const t = setTimeout(resolve, 5000)
        child.once('exit', () => { clearTimeout(t); resolve() })
      })
    }
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  }
}
