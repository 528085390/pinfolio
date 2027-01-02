#!/usr/bin/env node
// pinboard e2e 串行 runner。
//
//   node tests/run.mjs                 # core + monitor：自己起一个空库隔离实例，跑完删
//   node tests/run.mjs --only=core     # 只跑便签/资产/路由
//   node tests/run.mjs --only=ci       # CI 用：core 全部 + 影响查询 + 空观测页 + 首次工作流（不需要邮箱/采集端）
//   node tests/run.mjs --only=mail     # 邮件套件，使用本机假 IMAP
//   node tests/run.mjs --only=backup   # 独立 SQLite / PG17 备份、故障注入及恢复
//   node tests/run.mjs --only=all
//   node tests/run.mjs --keep          # 保留临时数据目录，排查用
//   E2E_BASE=http://127.0.0.1:7791 PINBOARD_TOKEN=... node tests/run.mjs
//                                      # 打已有隔离实例，不再自己起（必须自带测试身份并声明隔离）
//
// **规矩：测试数据不许和真实数据放一起。**
// 默认从 %TEMP% 里的空库启动，不复制、不打开、不读取任何个人 data 目录；
// 后台任务、历史导入、外部对象存储全关，出站只允许本地替身；跑完连目录一起删。
// 外部实例必须自带 PINBOARD_TOKEN 且 /api/health 声明 isolated/testMode，
// 禁止回退到本地库发令牌。规则见 tests/isolation.mjs。
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, writeFileSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { assertExternalInstance, isolatedEnv } from './isolation.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const KEEP = process.argv.includes('--keep')
const TEST_PASSWORD = 'e2e-password'

const CORE = [
  ['smoke', 'smoke.mjs'],
  ['e2e', 'e2e.mjs'],
  ['done-smoke', 'done-smoke.mjs'],
  ['e2e-done', 'e2e-done.mjs'],
  ['e2e-dblclick', 'e2e-dblclick.mjs'],
  ['e2e-filter', 'e2e-filter.mjs'],
  ['e2e-archive', 'e2e-archive.mjs'],
  ['e2e-tagbar', 'e2e-tagbar.mjs'],
  ['e2e-router', 'e2e-router.mjs'],
  ['e2e-tagpop', 'e2e-tagpop.mjs'],
  ['e2e-image', 'e2e-image.mjs'],
  ['e2e-note-drafts', 'e2e-note-drafts.mjs'],
  ['e2e-note-open', 'e2e-note-open.mjs'],
  ['e2e-files', 'e2e-files.mjs'],
  ['e2e-tagpop-outside', 'e2e-tagpop-outside.mjs'],
  ['e2e-renewals', 'e2e-renewals.mjs'],
  ['e2e-notifications', 'e2e-notifications.mjs'],
  ['e2e-today-layout', 'e2e-today-layout.mjs'],
  ['e2e-tasks', 'e2e-tasks.mjs'],
  ['e2e-inbox', 'e2e-inbox.mjs'],
  ['e2e-inbox-smart', 'e2e-inbox-smart.mjs'],
  ['e2e-i18n', 'e2e-i18n.mjs'],
  // e2e-services 已按当前服务台账 UI 重写，在 --only=services 与 CI 独立步骤中运行。
]

const AGENT_TAGS = [['e2e-agent-result-tags', 'e2e-agent-result-tags.mjs']]
const SUITES = {
  core: CORE,
  'agent-tags': AGENT_TAGS,
  services: [['e2e-services', 'e2e-services.mjs']],
  automation: [['e2e-automation', 'e2e-automation.mjs']],
  // CI 只跑「不依赖外部服务」的那批：core 全部 + 影响查询 + 空观测页 + 首次工作流。
  ci: [...CORE, ['e2e-impact', 'e2e-impact.mjs'], ['e2e-monitor-empty', 'e2e-monitor-empty.mjs'],
    ['e2e-workflow', 'e2e-workflow.mjs'], ['e2e-task-queues', 'e2e-task-queues.mjs'],
    ['e2e-task-search', 'e2e-task-search.mjs'], ['e2e-search-id', 'e2e-search-id.mjs'],
    ['e2e-relations', 'e2e-relations.mjs'],
    ['e2e-automation', 'e2e-automation.mjs'], ['e2e-saved-views', 'e2e-saved-views.mjs'],
    ['e2e-today-renewals', 'e2e-today-renewals.mjs'],
    ['e2e-view-paging', 'e2e-view-paging.mjs'],
    ['e2e-queue', 'e2e-queue.mjs'], ['e2e-task-refresh', 'e2e-task-refresh.mjs'], ['e2e-external-work', 'e2e-external-work.mjs'], ['queue-bridge', 'queue-bridge.test.mjs'],
    ['e2e-note-scope', 'e2e-note-scope.mjs'],
    ['e2e-agent-grants', 'e2e-agent-grants.mjs'],
    ['e2e-project-board', 'e2e-project-board.mjs'],
    ['e2e-project-execution', 'e2e-project-execution.mjs'],
    ['e2e-inbox-projects', 'e2e-inbox-projects.mjs'],
    ['e2e-today-dispatch', 'e2e-today-dispatch.mjs'],
    ['e2e-today-recovery', 'e2e-today-recovery.mjs'],
    ['e2e-events', 'e2e-events.mjs'],
    ['e2e-issue635-p1', 'e2e-issue635-p1.mjs'], ['e2e-issue635-p2', 'e2e-issue635-p2.mjs'],
    ['e2e-issue635-p3', 'e2e-issue635-p3.mjs'], ['e2e-issue60', 'e2e-issue60.mjs'], ...AGENT_TAGS],
  monitor: [
    ['e2e-monitor-note', 'e2e-monitor-note.mjs'],
    ['e2e-monitor-beat-tip', 'e2e-monitor-beat-tip.mjs'],
    ['e2e-monitor-drawer', 'e2e-monitor-drawer.mjs'],
    ['e2e-alert', 'e2e-alert.mjs'],
  ],
  mail: [
    ['e2e-mail', 'e2e-mail.mjs'],
    ['mail-api-smoke', 'fakeimap/mail-api-smoke.mjs'],
  ],
}

const onlyArg = process.argv.slice(2).find((a) => a.startsWith('--only='))
const requested = (onlyArg ? onlyArg.slice('--only='.length) : 'default')
  .split(',').map((s) => s.trim()).filter(Boolean)

// 需要制造目录故障，只允许脚本自己创建的临时实例，绝不接受已有实例。
if (requested.length === 1 && requested[0] === 'backup') {
  if (process.env.E2E_BASE) throw new Error('backup tests require private instances')
  for (const backend of ['sqlite', 'postgresql']) {
    const child = spawn(process.execPath, ['--import', 'tsx', 'tests/e2e-backup.mjs', backend], {
      cwd: ROOT, stdio: 'inherit', windowsHide: true,
    })
    const code = await new Promise(resolve => child.once('exit', resolve))
    if (code !== 0) process.exit(1)
  }
  process.exit(0)
}

if (requested.length === 1 && requested[0] === 'recovery') {
  const child = spawn(process.execPath, ['tests/e2e-today-recovery.mjs'], {
    cwd: ROOT, stdio: 'inherit', windowsHide: true,
  })
  const code = await new Promise(resolve => child.once('exit', resolve))
  process.exit(code ?? 1)
}

// 旧的 outbound 段会直连真实 Kuma 并改它的全局设置；Kuma 已退役，整段移除，
// 出站校验改由隔离实例的本地替身单测覆盖（tests/unit/probe-http.test.mts 等）。
const groups = requested.includes('all') || requested.includes('default')
  ? ['core', 'monitor']
  : requested.filter((g) => g !== 'outbound')

// 本地调试：E2E_ONLY=e2e-image,e2e-files 只跑这几个脚本（CI 不设它 = 全跑）
const PICK = (process.env.E2E_ONLY || '').split(',').map((s) => s.trim()).filter(Boolean)
const pickS = (list) => (PICK.length ? list.filter(([name]) => PICK.includes(name)) : list)

const unknown = groups.filter((g) => !SUITES[g])
if (unknown.length) {
  console.error('[run] 不认识的套件：' + unknown.join(', ') + '（可选 core / agent-tags / services / ci / monitor / mail / all）')
  process.exit(2)
}

// 允许自建临时实例。外部邮件测试必须和已验证的目标完全一致。
if (groups.includes('mail') && (process.env.MAIL_E2E_BASE || '') !== (process.env.E2E_BASE || '')) {
  console.error('[run] MAIL_E2E_BASE must match E2E_BASE')
  process.exit(2)
}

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
    const lines = readFileSync(file, 'utf8').trimEnd().split('\n')
    return lines.slice(-15).join('\n')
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
      if (r.ok) return await r.json()
    } catch {
      // 还没起来
    }
    await new Promise((r) => setTimeout(r, 300))
  }
  throw new Error('等不到 ' + base + '/api/health：\n' + tailLog(logPath))
}

// 起一个干净的空库实例：不读个人 data 目录、不导入历史配置、不挂后台任务。
const seedImpact = groups.length === 1 && groups[0] === 'services'

async function startIsolated() {
  const dataDir = mkdtempSync(join(tmpdir(), 'pinfolio-e2e-'))
  if (seedImpact) {
    writeFileSync(join(dataDir, 'metrics.json'), JSON.stringify({
      hosts: [{ id: 'e2e-srv-a', label: 'E2E 节点 A' }],
    }))
  }
  const port = await freePort()
  const logPath = join(dataDir, 'server.log')
  const fd = openSync(logPath, 'a')
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: ROOT,
    env: { ...process.env, ...isolatedEnv({ dataDir, port, password: TEST_PASSWORD }),
      SERVICES_FILE: join(dataDir, 'services.json'), PINBOARD_METRICS_BASE: 'http://127.0.0.1:' + port + '/',
      PINFOLIO_PROBE_ALLOWLIST: '127.0.0.1',
      MONITOR_ACTIONS: join(dataDir, 'actions.json'), MONITOR_SNAPSHOT: join(dataDir, 'monitor-snapshot.md') },
    stdio: ['ignore', fd, fd],
    windowsHide: true,
  })
  closeSync(fd)

  const base = 'http://127.0.0.1:' + port
  await waitHealth(base, child, logPath)
  return { base, dataDir, child, logPath }
}

// 鉴权：fetch 型脚本靠 API token（写进本次隔离实例的 api_tokens，名字固定 e2e），
// 浏览器脚本靠 PINBOARD_PASSWORD 走登录页（见 tests/login.mjs）。
function makeToken(dbFile) {
  if (process.env.PINBOARD_TOKEN) return process.env.PINBOARD_TOKEN
  if (!dbFile || !existsFile(dbFile)) {
    throw new Error('[run] 找不到本次隔离实例的数据库 ' + dbFile + '；绝不回退到本地库发 token')
  }
  const db = new DatabaseSync(dbFile)
  try {
    db.prepare("DELETE FROM api_tokens WHERE name = 'e2e'").run()
    const token = 'pb_' + randomBytes(32).toString('base64url')
    db.prepare('INSERT INTO api_tokens (id, name, token_hash, created_at) VALUES (?, ?, ?, ?)')
      .run(randomBytes(8).toString('hex'), 'e2e', createHash('sha256').update(token).digest('hex'), new Date().toISOString())
    return token
  } finally {
    db.close()
  }
}

function existsFile(p) {
  try { return readFileSync(p).length >= 0 } catch { return false }
}

let instance = null
async function stopInstance() {
  if (!instance) return
  const { child, dataDir } = instance
  instance = null
  if (child.exitCode === null) {
    child.kill()
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 5000)
      child.once('exit', () => { clearTimeout(t); resolve() })
    })
  }
  if (KEEP) {
    console.log('[run] --keep：保留临时数据目录 ' + dataDir)
    return
  }
  try {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  } catch (e) {
    console.warn('[run] 临时目录没删干净：' + dataDir + '（' + e.message + '）')
  }
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { await stopInstance(); process.exit(130) })

const external = (process.env.E2E_BASE || '').replace(/\/+$/, '')
let base
let health
let token
if (external) {
  try {
    const r = await fetch(external + '/api/health', { signal: AbortSignal.timeout(5000) })
    if (!r.ok) throw new Error('HTTP ' + r.status)
    health = await r.json()
  } catch (e) {
    console.error('[run] 连不上 ' + external + '/api/health：' + e.message)
    process.exit(2)
  }
  try {
    assertExternalInstance({ base: external, health, token: process.env.PINBOARD_TOKEN })
  } catch (e) {
    console.error('[run] 拒绝外部实例：' + e.message)
    process.exit(2)
  }
  token = process.env.PINBOARD_TOKEN
  // 确认自带身份确实可用（而不是只声明了一个环境变量）
  try {
    const auth = await fetch(external + '/api/notes', {
      headers: { authorization: 'Bearer ' + token },
      signal: AbortSignal.timeout(5000),
    })
    if (!auth.ok) throw new Error('HTTP ' + auth.status)
  } catch (e) {
    console.error('[run] 外部实例的 PINBOARD_TOKEN 无效：' + e.message)
    process.exit(2)
  }
  base = external
  console.log('[run] 用自带身份的隔离实例 ' + base + '（不再自己起隔离实例）')
} else {
  instance = await startIsolated()
  base = instance.base
  health = { isolated: true, testMode: true }
  console.log('[run] 空库隔离实例 ' + base + '（数据 ' + instance.dataDir + '，跑完删除）')
  token = makeToken(join(instance.dataDir, 'pinboard.db'))
  if (groups.includes('monitor')) {
    // 只给 runner 新建的库注入样例。卡片、心跳提示和抽屉共用同一组回环数据。
    const db = new DatabaseSync(join(instance.dataDir, 'pinboard.db'))
    try {
      const add = db.prepare(`INSERT INTO monitors
        (name, type, group_name, url, description, show_msg, policy_json, created_at, updated_at)
        VALUES (?, ?, 'E2E', ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
      const beat = db.prepare('INSERT INTO heartbeats(monitor_id,status,time,ping,msg) VALUES (?,1,?,?,?)')
      const policy = JSON.stringify({ v: 1, gate: { when: { monitorStatus: { name: 'B-reference', is: 'UP' } }, recheck: 300 } })
      for (const [name, type, desc, show, rule] of [
        ['A-local', 'http', 'Local probe', 1, null],
        ['B-reference', 'http', 'Reference probe', 0, null],
        ['C-policy', 'http', '', 0, policy],
        ['D-push', 'push', '', 0, null],
      ]) {
        const { lastInsertRowid } = add.run(name, type, type === 'http' ? base + '/api/health' : null, desc, show, rule)
        for (let n = 12; n > 0; n--) beat.run(lastInsertRowid, new Date(Date.now() - n * 60000).toISOString(), 20 + n, 'sample ' + n)
      }
    } finally { db.close() }
  }
  if (seedImpact) {
    const db = new DatabaseSync(join(instance.dataDir, 'pinboard.db'))
    try {
      db.exec(`
        INSERT INTO monitors(id,name,type,created_at,updated_at) VALUES
          (1,'up','http',datetime('now'),datetime('now')), (2,'down','http',datetime('now'),datetime('now'));
        INSERT INTO heartbeats(monitor_id,status,time) VALUES(1,1,datetime('now')),(2,0,datetime('now'));
        INSERT INTO host_metrics(host,ts,data,received_at) VALUES('e2e-srv-a',unixepoch(),'{}',datetime('now'));
      `)
    } finally {
      db.close()
    }
  }
}

const shim = pathToFileURL(join(ROOT, 'tests', 'auth-shim.mjs')).href

// e2e-alert 默认打 7799；跟着当前目标实例走，避免默认值把测试引到不存在的端口。
const env = {
  ...process.env,
  E2E_BASE: base,
  MAIL_E2E_BASE: groups.includes('mail') ? base : '',
  E2E_MONITOR_DIR: instance && groups.includes('monitor') ? instance.dataDir : '',
  E2E_IMPACT_FIXTURE: instance && seedImpact ? '1' : '',
  ALERT_E2E_BASE: process.env.ALERT_E2E_BASE || base,
  PINBOARD_TOKEN: token,
  PINBOARD_PASSWORD: instance ? TEST_PASSWORD : (process.env.PINBOARD_PASSWORD || ''),
  KUMA_DIR: '',
}

const failed = []
let passed = 0
const startedAll = Date.now()

try {
  for (const group of groups) {
    for (const [name, file] of pickS(SUITES[group])) {
      process.stdout.write('\n[run] ▶ ' + group + '/' + name + '\n')
      const started = Date.now()
      const code = await new Promise((resolve) => {
        const child = spawn(process.execPath, ['--import', shim, join(ROOT, 'tests', file)], {
          cwd: ROOT,
          env,
          stdio: 'inherit',
          windowsHide: true,
        })
        child.on('error', (e) => { console.error('[run] 启动失败：' + e.message); resolve(1) })
        child.on('exit', (c, signal) => resolve(c ?? (signal ? 1 : 0)))
      })
      const ms = Date.now() - started
      if (code === 0) { passed += 1; console.log('[run] ✔ ' + name + ' (' + ms + 'ms)') }
      else { failed.push(name); console.log('[run] ✘ ' + name + ' (exit ' + code + ', ' + ms + 'ms)') }
    }
  }
} finally {
  await stopInstance()
}

const total = passed + failed.length
console.log('\n[run] ===== 汇总：' + passed + '/' + total + ' 通过，用时 ' + Math.round((Date.now() - startedAll) / 1000) + 's =====')
if (failed.length) {
  console.log('[run] 失败：' + failed.join(', '))
  process.exit(1)
}
