import { realPg } from './pg-availability.mts'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createPgHonoApp } from '../../server/bootstrap/pg-app.js'
import { createPgAppContainer } from '../../server/bootstrap/pg-container.js'
import { createPgPool, type PgConfig } from '../../server/db/pg/index.js'
import { generateSecret, deriveKey, redactSecrets } from '../../server/secrets/crypto.js'
import {
  APP_VERSION,
  checkProductionDatabaseConfig,
  getBuildInfo,
} from '../../server/shared/infrastructure/build-info.js'
import {
  createLogger,
  isSafeRequestId,
  summarizeSql,
  type LogEntry,
} from '../../server/shared/infrastructure/logger.js'
import { Scheduler } from '../../server/shared/infrastructure/scheduler.js'
import { isChunkLoadError } from '../../web/components/ErrorBoundary.js'
import { probeTestPg, withTempPgCluster, withTestPgSchema } from '../helpers/pg-test-harness.mts'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..')

async function runWithRealPg<T>(fn: (baseConfig: PgConfig) => Promise<T>): Promise<T> {
  if (process.env.TEST_DATABASE_URL?.trim()) {
    const probe = await probeTestPg()
    if (!probe.available || !probe.baseConfig) {
      throw new Error(probe.reason ?? 'TEST_DATABASE_URL 不可用')
    }
    return fn(probe.baseConfig)
  }
  return withTempPgCluster(fn)
}

test('R5-1: 结构化日志 JSON/pretty 格式与敏感字段全量脱敏', () => {
  const entries: LogEntry[] = []
  const lines: string[] = []
  const log = createLogger({
    context: 'test',
    format: 'json',
    minLevel: 'debug',
    nowIso: () => '2026-12-26T00:00:00.000Z',
    write: (line, entry) => {
      lines.push(line)
      entries.push(entry)
    },
  })

  log.info('auth.attempt', {
    requestId: 'req-123',
    durationMs: 42,
    result: 'ok',
    password: 'super-secret-password',
    token: 'tok_live_abc',
    secret: 'my-secret',
    authorization: 'Bearer xyz999',
    privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----',
    cookie: 'pb_session=abc',
    databaseUrl: 'postgres://admin:p@ssword@db.internal:5432/pinfolio',
    nested: {
      note: 'connected to postgres://user:topsecret@127.0.0.1:5432/app with api_key=sk-12345',
      encrypted: 'enc:v1:abc:def:ghi',
    },
  })

  assert.equal(lines.length, 1)
  const parsed = JSON.parse(lines[0]!) as Record<string, any>
  assert.equal(parsed.ts, '2026-12-26T00:00:00.000Z')
  assert.equal(parsed.level, 'info')
  assert.equal(parsed.event, 'auth.attempt')
  assert.equal(parsed.context, 'test')
  assert.equal(parsed.requestId, 'req-123')
  assert.equal(parsed.durationMs, 42)
  assert.equal(parsed.result, 'ok')
  assert.equal(parsed.password, '***')
  assert.equal(parsed.token, '***')
  assert.equal(parsed.secret, '***')
  assert.equal(parsed.authorization, '***')
  assert.equal(parsed.privateKey, '***')
  assert.equal(parsed.cookie, '***')
  assert.ok(!lines[0]!.includes('super-secret-password'))
  assert.ok(!lines[0]!.includes('tok_live_abc'))
  assert.ok(!lines[0]!.includes('xyz999'))
  assert.ok(!lines[0]!.includes('OPENSSH PRIVATE KEY'))
  assert.ok(!lines[0]!.includes('topsecret'))
  assert.ok(!lines[0]!.includes('sk-12345'))
  assert.ok(!lines[0]!.includes('enc:v1:abc'))
  assert.ok(String(parsed.databaseUrl).includes('***'))
  assert.ok(String(parsed.nested.note).includes('***'))

  const prettyLines: string[] = []
  const prettyLog = createLogger({
    context: 'srv',
    format: 'pretty',
    nowIso: () => '2026-12-26T00:00:00.000Z',
    write: (line) => prettyLines.push(line),
  })
  prettyLog.warn('http.request', { requestId: 'r1', durationMs: 12, result: 'warn' })
  assert.match(prettyLines[0]!, /WARN http\.request \[srv\] req=r1 12ms result=warn/)

  assert.equal(isSafeRequestId('abc-123_456.789'), true)
  assert.equal(isSafeRequestId('bad\nheader'), false)
  assert.equal(isSafeRequestId('a'.repeat(100)), false)

  const sql = summarizeSql("SELECT * FROM users WHERE password = 'plain-password-value' AND id = $1")
  assert.ok(!sql.includes('plain-password-value'))
  assert.ok(sql.includes('***'))

  // P2-1: 自由文本中的 Authorization: Bearer <jwt> 与带引号含空格口令
  const bearerText = 'request failed with Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig and password="my secret pass" pwd=\'other secret\''
  const redactedBearer = redactSecrets(bearerText)
  assert.ok(!redactedBearer.includes('eyJhbGciOiJIUzI1NiJ9'))
  assert.ok(!redactedBearer.includes('my secret pass'))
  assert.ok(!redactedBearer.includes('other secret'))
  assert.ok(redactedBearer.includes('Authorization: ***'))
  assert.ok(redactedBearer.includes('password=***'))
  assert.ok(redactedBearer.includes('pwd=***'))

  // P3-1 & P3-2: 共享对象不误判环引用、真环引用可拦截、抛错 getter 不崩日志、accessKey/credential 遮蔽
  const shared = { ok: true }
  const circular: Record<string, unknown> = { name: 'root' }
  circular.self = circular
  const throwingObj: Record<string, unknown> = { safe: 'yes' }
  Object.defineProperty(throwingObj, 'boom', {
    enumerable: true,
    get() {
      throw new Error('getter exploded')
    },
  })
  const edgeLines: string[] = []
  const edgeLog = createLogger({
    format: 'json',
    write: (line) => edgeLines.push(line),
  })
  edgeLog.info('edge.case', {
    a: shared,
    b: shared,
    circular,
    throwingObj,
    accessKey: 'AKIAEXAMPLE',
    myCredential: 'cred-123',
  })
  const edgeParsed = JSON.parse(edgeLines[0]!) as Record<string, any>
  assert.deepEqual(edgeParsed.a, { ok: true })
  assert.deepEqual(edgeParsed.b, { ok: true })
  assert.equal(edgeParsed.circular.self, '[Circular]')
  assert.equal(edgeParsed.throwingObj.safe, 'yes')
  assert.equal(edgeParsed.throwingObj.boom, '[Unreadable]')
  assert.equal(edgeParsed.accessKey, '***')
  assert.equal(edgeParsed.myCredential, '***')
})

test('R5-2: Scheduler 任务日志与连续失败 3 次升级 error 告警', async () => {
  const entries: LogEntry[] = []
  const testLogger = createLogger({
    minLevel: 'debug',
    write: (_line, entry) => entries.push(entry),
  })
  let shouldFail = true
  const scheduler = new Scheduler({
    logger: testLogger,
    onError: () => {},
  })
  scheduler.register({
    name: 'flaky_job',
    intervalMs: 60_000,
    run: async () => {
      if (shouldFail) throw new Error('boom token=secret-job-token')
    },
  })

  await scheduler.runNow('flaky_job')
  await scheduler.runNow('flaky_job')
  assert.equal(entries.filter((e) => e.event === 'job.consecutive_failures').length, 0)

  await scheduler.runNow('flaky_job')
  const alerts = entries.filter((e) => e.event === 'job.consecutive_failures')
  assert.equal(alerts.length, 1)
  assert.equal(alerts[0]!.level, 'error')
  assert.equal(alerts[0]!.consecutiveFailures, 3)
  assert.ok(!JSON.stringify(alerts[0]!).includes('secret-job-token'))

  shouldFail = false
  await scheduler.runNow('flaky_job')
  const done = entries.filter((e) => e.event === 'job.completed')
  assert.equal(done.length, 1)
  assert.equal(done[0]!.result, 'ok')
})

test('R5-3: 构建身份与包版本一致，生产环境拒绝静默回落 SQLite', () => {
  const def = getBuildInfo({ database: 'postgresql', schemaVersion: '0001_initial', env: {} })
  assert.equal(def.version, APP_VERSION)
  assert.equal(def.version, JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version)
  assert.equal(def.commit, 'dev')
  assert.equal(def.buildTime, null)
  assert.equal(def.database, 'postgresql')

  const custom = getBuildInfo({
    database: 'sqlite',
    schemaVersion: 11,
    env: { PINFOLIO_COMMIT: 'abc1234', PINFOLIO_BUILD_TIME: '2026-12-26T00:00:00Z' },
  })
  assert.equal(custom.commit, 'abc1234')
  assert.equal(custom.buildTime, '2026-12-26T00:00:00Z')

  assert.equal(checkProductionDatabaseConfig({ NODE_ENV: 'development' }).ok, true)
  assert.equal(checkProductionDatabaseConfig({ NODE_ENV: 'production' }).ok, false)
  assert.equal(
    checkProductionDatabaseConfig({ NODE_ENV: 'production', PINFOLIO_ALLOW_SQLITE_FALLBACK: '1' }).ok,
    true,
  )
  assert.equal(
    checkProductionDatabaseConfig({ NODE_ENV: 'production', DATABASE_URL: 'postgres://u:p@localhost:5432/db' }).ok,
    true,
  )

  const res = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'server/index.ts'],
    {
      cwd: ROOT,
      env: { ...process.env, NODE_ENV: 'production', DATABASE_URL: '', PINFOLIO_ALLOW_SQLITE_FALLBACK: '' },
      encoding: 'utf8',
    },
  )
  assert.notEqual(res.status, 0, '生产模式无 DATABASE_URL 必须拒绝启动')
  assert.match(res.stderr, /Refusing to silently fall back to SQLite/)

  // P1-1 回归：NODE_ENV=production 下执行 --backup --local CLI 不应被生产防回落守卫误拦
  const cliDataDir = mkdtempSync(join(tmpdir(), 'pinfolio-r5-cli-sqlite-'))
  try {
    const backups = join(cliDataDir, 'backups')
    mkdirSync(backups)
    writeFileSync(join(backups, 'pinfolio-20991231-2359.tar.gz'), 'future')
    const cliRes = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'server/index.ts', '--backup', '--local'],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          NODE_ENV: 'production',
          DATABASE_URL: '',
          PINFOLIO_ALLOW_SQLITE_FALLBACK: '',
          PINBOARD_DATA: cliDataDir,
          BACKUP_DIR: '',
          BACKUP_KEEP: '1',
        },
        encoding: 'utf8',
      },
    )
    assert.equal(cliRes.status, 0, `SQLite --backup --local 在生产模式下不应被守卫误拦: ${cliRes.stderr}`)
    assert.ok(!cliRes.stderr.includes('Refusing to silently fall back to SQLite'))
    const files = readdirSync(backups)
    const name = files.find((f) => f.endsWith('.tar.gz'))
    assert.ok(name && name !== 'pinfolio-20991231-2359.tar.gz', '时钟回拨时必须保留本次 SQLite 包')
    assert.deepEqual(files.sort(), [name, name + '.manifest.json'])
  } finally {
    rmSync(cliDataDir, { recursive: true, force: true })
  }
})

test('R5-4: ErrorBoundary Chunk 错误识别与 dist/migrate-sqlite-to-pg.js 独立运行', () => {
  assert.equal(isChunkLoadError(new Error('Failed to fetch dynamically imported module: /assets/MailPage.js')), true)
  assert.equal(isChunkLoadError(Object.assign(new Error('missing'), { name: 'ChunkLoadError' })), true)
  assert.equal(isChunkLoadError(new Error('Importing a module script failed')), true)
  assert.equal(isChunkLoadError(new Error('Cannot read properties of undefined')), false)

  const bundled = join(ROOT, 'dist', 'migrate-sqlite-to-pg.js')
  if (existsSync(bundled)) {
    const out = execFileSync(process.execPath, [bundled, '--help'], { encoding: 'utf8' })
    assert.match(out, /Usage: DATABASE_URL=postgres:/)
  }
})

test('R5-5: pg-app.ts 静态导入闭包保持 0 server/db.ts、0 node:sqlite', () => {
  const entry = join(ROOT, 'server', 'bootstrap', 'pg-app.ts')
  const visited = new Set<string>()
  const violations: string[] = []
  const IMPORT_RE =
    /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[^'";]+?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*(?:,|\))/g

  function walk(file: string): void {
    if (visited.has(file) || !existsSync(file)) return
    visited.add(file)
    const src = readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/.*$/gm, '$1')
    for (const m of src.matchAll(IMPORT_RE)) {
      const spec = m[1] || m[2]
      if (!spec) continue
      if (spec === 'node:sqlite' || spec === 'sqlite') {
        violations.push(`${relative(ROOT, file)} -> ${spec}`)
        continue
      }
      if (!spec.startsWith('.')) continue
      const target = resolve(dirname(file), spec.replace(/\.js$/, '.ts'))
      const rel = relative(ROOT, target).replace(/\\/g, '/')
      if (rel === 'server/db.ts') {
        violations.push(`${relative(ROOT, file)} -> ${spec}`)
        continue
      }
      walk(target)
    }
  }

  walk(entry)
  assert.ok(visited.size > 15, `扫描文件数异常偏少: ${visited.size}`)
  assert.deepEqual(violations, [], `pg-app.ts 闭包出现 SQLite 依赖:\n${violations.join('\n')}`)
})

test('R5-6: PG17 实库验证 /api/system/status、/api/system/jobs、X-Request-Id 与慢 SQL 不打印参数值', realPg, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pinfolio-r5-pg-'))
  const secretKey = deriveKey(generateSecret())

  try {
    await runWithRealPg(async (baseConfig) => {
      await withTestPgSchema(baseConfig, async (pool, schemaName) => {
        // 1) 验证慢 SQL 日志绝不输出参数值
        const poolLogs: LogEntry[] = []
        const slowPool = createPgPool(baseConfig, {
          slowQueryMs: 5,
          logger: createLogger({
            minLevel: 'debug',
            write: (_line, entry) => poolLogs.push(entry),
          }),
        })
        try {
          const sensitiveParam = 'param-secret-never-log-999'
          await slowPool.query('SELECT pg_sleep(0.03), $1::text AS secret_echo', [sensitiveParam])
          const slowEntries = poolLogs.filter((e) => e.event === 'pg.slow_query')
          assert.ok(slowEntries.length >= 1, '应记录慢 SQL 警告')
          assert.ok(
            !JSON.stringify(slowEntries).includes(sensitiveParam),
            '慢 SQL 日志严禁打印参数值',
          )
        } finally {
          await slowPool.close()
        }

        // 2) 验证 PG17 容器下的 /api/system/* 鉴权与响应内容
        const container = await createPgAppContainer({
          pool,
          dataDir,
          secretKey,
          testMode: true,
          runMigrations: true,
          ownsPool: false,
        })
        const app = createPgHonoApp(container)

        try {
          const unauthStatus = await app.request('/api/system/status')
          assert.equal(unauthStatus.status, 401)
          assert.ok(unauthStatus.headers.get('x-request-id'))

          const unauthJobs = await app.request('/api/system/jobs', {
            headers: { 'x-request-id': 'safe-req-id-01' },
          })
          assert.equal(unauthJobs.status, 401)
          assert.equal(unauthJobs.headers.get('x-request-id'), 'safe-req-id-01')

          // 首次设置管理员密码并拿到会话 Cookie
          const setupRes = await app.request('/api/auth/setup', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ password: 'test-password-1234' }),
          })
          assert.equal(setupRes.status, 200)
          const cookie = setupRes.headers.get('set-cookie')?.split(';')[0] ?? ''
          assert.ok(cookie)

          // 注册一个连续失败 3 次的任务，确认告警透出
          container.scheduler.register({
            name: 'r5_test_failing_job',
            intervalMs: 60_000,
            run: async () => {
              throw new Error('simulated failure token=do-not-leak')
            },
          })
          await container.scheduler.runNow('r5_test_failing_job')
          await container.scheduler.runNow('r5_test_failing_job')
          await container.scheduler.runNow('r5_test_failing_job')

          const statusRes = await app.request('/api/system/status', {
            headers: { cookie },
          })
          assert.equal(statusRes.status, 200)
          const statusBody = (await statusRes.json()) as Record<string, any>
          assert.equal(statusBody.version, APP_VERSION)
          assert.equal(statusBody.database, 'postgresql')
          assert.ok(statusBody.schemaVersion)
          assert.equal(typeof statusBody.pool?.totalCount, 'number')
          assert.equal(typeof statusBody.pool?.idleCount, 'number')
          assert.equal(typeof statusBody.pool?.waitingCount, 'number')
          assert.ok(
            statusBody.alerts.some(
              (a: { code: string; target?: string }) =>
                a.code === 'job.consecutive_failures' && a.target === 'r5_test_failing_job',
            ),
            '应产生连续失败告警',
          )
          assert.ok(!JSON.stringify(statusBody).includes('do-not-leak'))
          assert.ok(!JSON.stringify(statusBody).includes('test-password-1234'))

          const jobsRes = await app.request('/api/system/jobs', {
            headers: { cookie },
          })
          assert.equal(jobsRes.status, 200)
          const jobsBody = (await jobsRes.json()) as { jobs: Array<Record<string, any>> }
          const failing = jobsBody.jobs.find((j) => j.name === 'r5_test_failing_job')
          assert.ok(failing, '应返回已登记任务')
          assert.equal(failing.status, 'failed')
          assert.equal(failing.consecutiveFailures, 3)
          assert.ok(!String(failing.lastError ?? '').includes('do-not-leak'))
          assert.ok(String(failing.lastError ?? '').includes('***'))
        } finally {
          await container.close()
        }

        // 源码默认路径和打包后的 --local 自定义目录都要实际执行清理。
        const bundledServer = join(ROOT, 'dist', 'server.js')
        // 仅在子进程中模拟发布后无法列目录，不依赖操作系统权限模型。
        const denyListing = `import fs from 'node:fs'
          import { syncBuiltinESMExports } from 'node:module'
          import { join } from 'node:path'
          const read = fs.readdirSync
          fs.readdirSync = (dir, ...args) => {
            if (dir === join(process.env.PINBOARD_DATA, 'backups')) throw new Error('EACCES: private path')
            return read(dir, ...args)
          }
          syncBuiltinESMExports()`
        for (const { bundled, keep, expected, deny } of [
          { bundled: false, keep: '1', expected: 1 },
          { bundled: true, keep: '1', expected: 1 },
          { bundled: false, keep: '0', expected: 14 },
          { bundled: false, keep: '-2', expected: 1 },
          { bundled: false, keep: 'invalid', expected: 14 },
          { bundled: false, keep: '1.5', expected: 1 },
          { bundled: false, keep: '1', expected: 15, deny: true },
        ]) {
          if (bundled && !existsSync(bundledServer)) continue
          const pgCliDir = mkdtempSync(join(tmpdir(), 'pinfolio-r5-cli-pg-'))
          const pgBackupDir = join(pgCliDir, bundled ? 'custom' : 'backups')
          const baseUrl = baseConfig.connectionString
            ?? `postgres://${encodeURIComponent(baseConfig.user ?? 'postgres')}:${encodeURIComponent(baseConfig.password ?? '')}@${baseConfig.host ?? '127.0.0.1'}:${baseConfig.port ?? 5432}/${encodeURIComponent(baseConfig.database ?? 'postgres')}`
          const parsedDbUrl = new URL(baseUrl)
          parsedDbUrl.searchParams.set('options', `-c search_path=${schemaName}`)
          const dbUrl = parsedDbUrl.toString()
          try {
            mkdirSync(pgBackupDir)
            const old = Array.from({ length: 14 }, (_, i) => `pinfolio-pg-${2001 + i}-01-01T00-00-00-000Z.tar.gz`)
            const pair = (name: string) => [name, name + '.manifest.json']
            for (const file of old.flatMap(pair)) writeFileSync(join(pgBackupDir, file), 'old')
            const args = bundled ? [bundledServer, '--backup', '--local'] : ['--import', 'tsx', 'server/index.ts', '--backup']
            if (deny) args.unshift('--import', 'data:text/javascript,' + encodeURIComponent(denyListing))
            const cliRes = spawnSync(
              process.execPath,
              args,
              {
                cwd: ROOT,
                env: {
                  ...process.env,
                  NODE_ENV: 'production',
                  DATABASE_URL: dbUrl,
                  PINBOARD_DATA: pgCliDir,
                  BACKUP_DIR: bundled ? pgBackupDir : '',
                  BACKUP_KEEP: keep,
                },
                encoding: 'utf8',
                timeout: 15_000,
              },
            )
            assert.equal(cliRes.status, 0, `PG17 --backup 失败 (bundled=${bundled}, keep=${keep}): ${cliRes.stderr}`)
            if (deny) {
              assert.match(cliRes.stderr, /Could not prune local archives/)
              assert.doesNotMatch(cliRes.stderr, /private path/)
            }
            assert.ok(!cliRes.stdout.includes('服务已启动'), 'PG17 --backup 不得启动 HTTP 服务')
            const files = readdirSync(pgBackupDir)
            assert.ok(!existsSync(join(pgCliDir, 'pinboard.db')))
            const tarName = files.find((f) => f.endsWith('.tar.gz') && !old.includes(f))
            assert.ok(tarName, 'PG17 --backup --local 应生成 .tar.gz')
            const retained = [...old.slice(old.length + 1 - expected), tarName]
            assert.deepEqual(files.sort(), retained.flatMap(pair).sort(), `BACKUP_KEEP=${keep}, deny=${!!deny}`)
          } finally {
            rmSync(pgCliDir, { recursive: true, force: true })
          }
        }
      })
    })
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})
