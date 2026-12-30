// 由 tests/run.mjs --only=backup 在独立进程中调用，每次都新建数据根。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { serve } from '@hono/node-server'
import { chromium } from 'playwright-core'
import { CHROME } from '../tools/chrome-path.mjs'
import { isolatedEnv } from './isolation.mjs'

const backend = process.argv[2]
assert.ok(['sqlite', 'postgresql'].includes(backend))
const pg = backend === 'postgresql'
const root = mkdtempSync(join(tmpdir(), 'pinfolio-backup-browser-'))
const dataDir = join(root, 'source')
mkdirSync(dataDir)
const dir = join(dataDir, 'backups')
const password = randomBytes(24).toString('hex')
Object.assign(process.env, isolatedEnv({ dataDir, port: 0, password }), {
  NODE_ENV: 'test', DATABASE_URL: '', TEST_DATABASE_URL: '', PINBOARD_SECRET: '',
  SERVICES_FILE: join(dataDir, 'services.json'), MONITOR_SNAPSHOT: join(dataDir, 'monitors.md'),
  BACKUP: '1', BACKUP_DIR: dir, BACKUP_KEEP: '2', BACKUP_HOUR: '22', TZ: 'Asia/Shanghai',
})

async function exercise(base, readRun) {
  process.env.E2E_BASE = base
  const { login } = await import('./login.mjs')
  const auth = await (await fetch(base + '/api/auth/state')).json()
  if (auth.setupRequired) {
    const res = await fetch(base + '/api/auth/setup', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }),
    })
    assert.equal(res.status, 200)
  }
  const browser = await chromium.launch({ executablePath: CHROME })
  try {
    const page = await browser.newPage({ locale: 'zh-CN', reducedMotion: 'reduce',
      viewport: { width: 1280, height: 860 }, permissions: ['clipboard-read', 'clipboard-write'] })
    page.setDefaultTimeout(12_000)
    const errors = []
    page.on('pageerror', err => errors.push(err.message))
    await login(page, base, { pin: false })
    async function api(path, data) {
      const response = await page.request.fetch(base + '/api/' + path, {
        method: data ? 'POST' : 'GET', data,
        headers: Buffer.isBuffer(data) ? { 'x-pinfolio-upload': '1' } : {},
      })
      assert.ok(response.ok(), path + ' ' + response.status())
      return response.json()
    }
    const bytes = randomBytes(1024)
    const file = await api('attachments?name=fixture.bin', bytes)
    const content = 'backup fixture [fixture.bin](' + file.url + ')'
    const note = await api('notes', { content })
    const task = await api('tasks', { title: 'backup task' })
    const project = await api('projects', { name: 'backup project' })
    await api('projects/' + project.id + '/links', { kind: 'note', id: note.id })
    const source = async () => Promise.all([
      api('notes/' + note.id), api('tasks/' + task.id), api('projects/' + project.id),
      page.request.get(base + file.url).then(r => r.body()),
    ])
    const original = await source()
    assert.deepEqual(original[3], bytes)
    const run = page.getByRole('button', { name: '立即备份' })
    const row = name => page.locator('.bk-table tr').filter({ hasText: name })
    const clickRun = async ok => {
      const result = page.waitForResponse(base + '/api/backup/run')
      await run.click()
      assert.equal((await (await result).json()).report.local.ok, ok)
      await page.locator(ok ? '.bk-card-head .bk-pill.is-ok' : '.bk-card-head .bk-pill.is-bad').first().waitFor()
    }
    const fits = async () => {
      const overflow = await page.evaluate(() => [
        document.documentElement, ...document.querySelectorAll('.content,.page-backup,.bk-table-wrap,.bk-card,.bk-manifest,.bk-restore-row, .bk-restore-row code'),
      ].filter(el => el.scrollWidth > el.clientWidth + 1).map(el => [el.className, el.scrollWidth, el.clientWidth]))
      assert.deepEqual(overflow, [])
    }
    await page.goto(base + '/backup')
    await page.getByText(/每日 22:00（Asia\/Shanghai）/).waitFor()
    await page.getByText('写包成功后保留 2 份').waitFor()
    assert.equal(await page.locator('.bk-form').count(), pg ? 0 : 1)
    assert.equal(await page.getByRole('button', { name: '测试连接' }).count(), pg ? 0 : 1)
    if (pg) await page.getByText(/PostgreSQL 主库暂不支持远程副本/).waitFor()
    const counts = []
    for (let i = 0; i < (pg ? 3 : 1); i++) {
      await clickRun(true)
      counts.push((await api('backup')).local.count)
    }
    assert.deepEqual(counts, pg ? [1, 2, 2] : [1])
    await page.reload()
    const success = (await api('backup')).local.state
    const name = success.archiveName
    assert.match(name, /^pinfolio-[\w-]+\.tar\.gz$/)
    assert.equal((await readRun(success.runKey)).archive_name, name)
    await page.locator('.bk-pill.is-ok', { hasText: name }).waitFor()
    await row(name).getByText('清单').click()
    await page.locator('.bk-scope-list').getByText(pg ? /清单列有 PostgreSQL 逻辑快照/ : /清单列有 SQLite 数据库快照/).waitFor()
    await page.locator('.bk-members').getByText('data/uploads/' + file.id + '.bin').waitFor()
    await fits()
    const download = page.waitForEvent('download')
    await row(name).getByText('下载').click()
    const copy = join(root, 'download.tar.gz')
    await (await download).saveAs(copy)
    const archive = readFileSync(join(dir, name))
    assert.deepEqual(readFileSync(copy), archive)
    await page.setViewportSize({ width: 390, height: 844 })
    await fits()
    const path = 'data/backups/' + name
    const drill = 'node --import tsx tools/restore-drill.ts --backup ' + path
    const expected = pg ? [drill + ' --dry-run', drill]
      : ['pnpm restore -- --backup ' + path + ' --target data-restored --data-dir']
    const commands = page.locator('.bk-restore-row')
    assert.deepEqual(await commands.locator('code').allTextContents(), expected)
    for (const [i, text] of expected.entries()) {
      await commands.nth(i).getByRole('button').click()
      await commands.nth(i).getByText(/已复制/).waitFor()
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), text)
      await fits()
      const target = join(root, 'restored')
      const args = pg ? ['tools/restore-drill.ts', '--backup', copy, ...(i ? [] : ['--dry-run'])]
        : ['tools/restore.ts', '--backup', copy, '--target', target, '--data-dir']
      const output = execFileSync(process.execPath, ['--import', 'tsx', ...args], {
        encoding: 'utf8', windowsHide: true, timeout: 120_000,
        env: { ...process.env, PINBOARD_DATA: pg ? '' : dataDir, PINBOARD_PASSWORD: '', SERVICES_FILE: '' },
      })
      if (pg) {
        const result = JSON.parse(output)
        assert.equal(result.restored, i === 1)
        assert.equal(result.archiveSha256, createHash('sha256').update(archive).digest('hex'))
        assert.equal(result.tables, 64)
        for (const table of ['notes', 'attachments', 'tasks', 'projects']) assert.equal(result.counts[table], 1)
        if (i) {
          assert.equal(Object.keys(result.checksums).length, 64)
          assert.equal(result.sequences, 40)
        }
      } else {
        const db = new DatabaseSync(join(target, 'pinboard.db'), { readOnly: true })
        try {
          assert.equal(db.prepare('SELECT content FROM notes').get().content, content)
          assert.equal(db.prepare('SELECT title FROM tasks').get().title, 'backup task')
          assert.equal(db.prepare('SELECT name FROM projects').get().name, 'backup project')
          assert.deepEqual(readFileSync(join(target, 'uploads', file.id + '.bin')), bytes)
        } finally { db.close() }
      }
    }
    assert.deepEqual(readFileSync(copy), archive)
    assert.deepEqual(await source(), original)
    console.log(backend, browser.version(), 'counts', counts, '1280/390 download byte-exact', archive.length,
      pg ? 'preflight + restore 64 checksums / 40 sequences' : 'SQLite --data-dir readback', 'source unchanged')

    // 仅在本进程创建的私有根内模拟目录不可用，保留原归档用于比对。
    renameSync(dir, dir + '-saved')
    writeFileSync(dir, 'blocked')
    await clickRun(false)
    await page.reload()
    await page.getByText(/无法读取备份目录/).waitFor()
    const failed = (await api('backup')).local
    assert.equal(failed.state.ok, false)
    assert.deepEqual(failed.lastSuccess, success)
    assert.equal((await readRun(failed.state.runKey)).status, 'failed')
    await page.locator('.bk-pill.is-bad', { hasText: failed.state.error }).waitFor()
    await page.locator('.bk-kpi', { hasText: name }).waitFor()
    await fits()
    unlinkSync(dir)
    renameSync(dir + '-saved', dir)
    assert.deepEqual(readFileSync(join(dir, name)), archive)
    const events = (await api('events?source=backup')).items
    assert.equal(events.length, 1)
    assert.equal(events[0].resourceId, failed.state.runKey)
    assert.equal(events[0].type, 'backup.failed')
    await page.goto(base + '/events')
    await page.locator('.ev-row', { hasText: '备份失败' }).first().waitFor()

    const unknown = 'pinfolio-20200101-0100.tar.gz'
    writeFileSync(join(dir, unknown), 'unknown')
    writeFileSync(join(dir, unknown + '.manifest.json'), JSON.stringify({ members: [] }))
    process.env.BACKUP = '0'
    await page.goto(base + '/backup')
    await page.getByText('定时任务已关闭').waitFor()
    await page.getByText('本机备份已禁用').waitFor()
    assert.ok(await run.isDisabled())
    await row(unknown).getByText(pg ? '清单' : 'SQLite 恢复命令').click()
    await page.getByText(/未确认数据库快照/).waitFor()
    assert.equal(await page.locator('.bk-feedback.is-ok').count(), 0)
    assert.equal(await commands.count(), 0)
    await fits()
    await page.evaluate(() => localStorage.setItem('pinboard-locale', 'en'))
    await page.reload()
    await page.getByText('Schedule disabled').waitFor()
    await row(name).getByText('Manifest').click()
    await page.getByText(/Recovery is unverified/).waitFor()
    await fits()
    assert.deepEqual(errors, [])
    console.log('PASS', backend, 'success/failure reload, backup.failed, unknown, disabled, zh/en, no overflow')
  } finally { await browser.close() }
}

try {
  if (pg) {
    const { withTempPgCluster, withTestPgSchema } = await import('./helpers/pg-test-harness.mts')
    const { createPgAppContainer } = await import('../server/bootstrap/pg-container.ts')
    const { createPgHonoApp } = await import('../server/bootstrap/pg-app.ts')
    await withTempPgCluster(config => withTestPgSchema(config, async pool => {
      const version = (await pool.query('SHOW server_version')).rows[0].server_version
      assert.match(version, /^17\./)
      console.log('PostgreSQL', version)
      const app = await createPgAppContainer({ pool, dataDir, testMode: true, ownsPool: false })
      const server = serve({ fetch: createPgHonoApp(app).fetch, hostname: '127.0.0.1', port: 0 })
      try {
        if (!server.listening) await once(server, 'listening')
        await exercise('http://127.0.0.1:' + server.address().port, async key =>
          (await pool.query('SELECT * FROM backup_runs WHERE run_key=$1', [key])).rows[0])
      } finally {
        await new Promise(resolve => server.close(resolve))
        await app.close()
      }
    }))
  } else {
    const { db } = await import('../server/db.js')
    const { startServer } = await import('../server/app.js')
    const server = await startServer({ port: 0, hostname: '127.0.0.1' })
    try {
      await exercise(server.url, key => db.prepare('SELECT * FROM backup_runs WHERE run_key=?').get(key))
    } finally { await server.close(); db.close() }
  }
} finally { rmSync(root, { recursive: true, force: true, maxRetries: 5 }) }
