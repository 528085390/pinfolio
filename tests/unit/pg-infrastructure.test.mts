import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildSync } from 'esbuild'
import {
  computeSqlChecksum,
  DEFAULT_PG_CONNECTION_TIMEOUT_MS,
  DEFAULT_PG_IDLE_TIMEOUT_MS,
  DEFAULT_PG_POOL_MAX,
  DEFAULT_PG_STATEMENT_TIMEOUT_MS,
  describePgConfig,
  getPgSchemaStatus,
  loadMigrationFiles,
  MAX_PG_TX_RETRIES,
  migratePg,
  PG_MIGRATION_LOCK_KEY,
  PgUnitOfWork,
  redactDatabaseUrl,
  resolveMigrationsDir,
  resolvePgConfig,
} from '../../server/db/pg/index.js'
import type { PgClientHandle, PgPoolHandle } from '../../server/db/pg/pool.js'
import type { QueryResult } from '../../server/shared/domain/unit-of-work.js'
import { canonicalizeRow, hashCanonicalRows } from '../helpers/migration-verifier.mts'
import { probeTestPg, withTestPgSchema } from '../helpers/pg-test-harness.mts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

interface FakeQueryCall {
  clientId: number
  sql: string
  params: readonly unknown[]
}

interface FakeReleaseRecord {
  clientId: number
  err: Error | boolean | undefined
}

function createFakePool(
  handler: (sql: string, params: readonly unknown[], clientId: number) => QueryResult<any> | Promise<QueryResult<any>>,
) {
  let nextClientId = 1
  const calls: FakeQueryCall[] = []
  const releases: FakeReleaseRecord[] = []
  let activeClients = 0

  const pool: Pick<PgPoolHandle, 'query' | 'withClient'> = {
    async query<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<QueryResult<T>> {
      calls.push({ clientId: 0, sql, params })
      return handler(sql, params, 0) as Promise<QueryResult<T>>
    },
    async withClient<T>(fn: (client: PgClientHandle) => Promise<T>): Promise<T> {
      const clientId = nextClientId++
      activeClients++
      let brokenErr: Error | undefined
      let released = false
      let thrownErr: Error | undefined
      const client: PgClientHandle = {
        async query<R = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<QueryResult<R>> {
          calls.push({ clientId, sql, params })
          return handler(sql, params, clientId) as Promise<QueryResult<R>>
        },
        markBroken(err: Error): void {
          if (!brokenErr) brokenErr = err
        },
        release(err?: Error | boolean): void {
          if (released) return
          released = true
          releases.push({ clientId, err: err ?? brokenErr })
        },
      }
      try {
        return await fn(client)
      } catch (err) {
        thrownErr = err instanceof Error ? err : new Error(String(err))
        throw err
      } finally {
        activeClients--
        if (!released) client.release(brokenErr ?? thrownErr)
      }
    },
  }

  return {
    pool,
    calls,
    releases,
    getActiveClients: () => activeClients,
    getReleasedClients: () => releases.length,
  }
}

test('pg config: 默认值、DATABASE_URL、离散 PG* 与 PGSSLMODE 语义', () => {
  const defaults = resolvePgConfig({})
  assert.equal(defaults.max, DEFAULT_PG_POOL_MAX)
  assert.equal(defaults.connectionTimeoutMillis, DEFAULT_PG_CONNECTION_TIMEOUT_MS)
  assert.equal(defaults.idleTimeoutMillis, DEFAULT_PG_IDLE_TIMEOUT_MS)
  assert.equal(defaults.statementTimeoutMillis, DEFAULT_PG_STATEMENT_TIMEOUT_MS)
  assert.equal(defaults.applicationName, 'pinfolio')

  const parsed = resolvePgConfig({
    DATABASE_URL: 'postgres://pinuser:s3cr%40t@db.internal:5433/pinfolio?sslmode=require',
    PG_POOL_MAX: '24',
    PG_CONNECTION_TIMEOUT_MS: '4000',
    PG_IDLE_TIMEOUT_MS: '12000',
    PG_STATEMENT_TIMEOUT_MS: '8000',
  })
  assert.equal(parsed.max, 24)
  assert.equal(parsed.connectionTimeoutMillis, 4000)
  assert.equal(parsed.idleTimeoutMillis, 12000)
  assert.equal(parsed.statementTimeoutMillis, 8000)
  assert.equal(parsed.sslMode, 'require')
  assert.deepEqual(parsed.ssl, { rejectUnauthorized: true })

  const noVerify = resolvePgConfig({ PGSSLMODE: 'no-verify' })
  assert.deepEqual(noVerify.ssl, { rejectUnauthorized: false })

  assert.throws(
    () => resolvePgConfig({ PGSSLMODE: 'prefer' }),
    /Unsupported PGSSLMODE "prefer"/,
  )
  assert.throws(
    () => resolvePgConfig({ PGSSLMODE: 'allow' }),
    /Unsupported PGSSLMODE "allow"/,
  )

  const desc = describePgConfig(parsed)
  assert.equal(String(desc.connectionString).includes('s3cr'), false)
  assert.equal(String(desc.connectionString).includes('***'), true)

  const discrete = resolvePgConfig({
    PGHOST: '127.0.0.1',
    PGPORT: '5432',
    PGDATABASE: 'pinfolio_test',
    PGUSER: 'postgres',
    PGPASSWORD: 'secret-value',
    PGSSLMODE: 'disable',
  })
  assert.equal(discrete.host, '127.0.0.1')
  assert.equal(discrete.port, 5432)
  assert.equal(discrete.database, 'pinfolio_test')
  assert.equal(discrete.ssl, false)
  assert.equal(describePgConfig(discrete).hasPassword, true)
  assert.equal('password' in describePgConfig(discrete), false)
})

test('pg config: redactDatabaseUrl 严格脱敏标准 URI、含未编码 @ 畸形 URI 与 libpq key=value', () => {
  const url = 'postgresql://alice:p%40ssword123@example.com:5432/mydb?password=rawpass&sslpassword=keypass&sslmode=verify-full'
  const redacted = redactDatabaseUrl(url)
  assert.equal(redacted.includes('p%40ssword123'), false)
  assert.equal(redacted.includes('rawpass'), false)
  assert.equal(redacted.includes('keypass'), false)
  assert.equal(redacted.includes('***'), true)
  assert.equal(redacted.includes('sslmode=verify-full'), true)

  const malformed = 'postgres://bob:p@ss@secretPart@not a valid url/mydb?password=oops'
  const redactedMalformed = redactDatabaseUrl(malformed)
  assert.equal(redactedMalformed.includes('p@ss'), false)
  assert.equal(redactedMalformed.includes('secretPart'), false)
  assert.equal(redactedMalformed.includes('oops'), false)
  assert.equal(redactedMalformed.includes('***'), true)

  const libpq = "host=db.internal port=5432 user=pin password='my super secret' sslpassword=tlskey dbname=pinfolio"
  const redactedLibpq = redactDatabaseUrl(libpq)
  assert.equal(redactedLibpq.includes('my super secret'), false)
  assert.equal(redactedLibpq.includes('tlskey'), false)
  assert.equal(redactedLibpq.includes('password=***'), true)
  assert.equal(redactedLibpq.includes('sslpassword=***'), true)
})

test('PgUnitOfWork: 顶层提交、回滚、隔离级别、嵌套 SAVEPOINT 与连接销毁', async () => {
  const fake = createFakePool(async () => ({ rows: [], rowCount: 0 }))
  const uow = new PgUnitOfWork(fake.pool)

  assert.equal(uow.isInTransaction(), false)

  // 顶层提交 + 指定隔离级别
  const result = await uow.withTransaction(async (tx) => {
    assert.equal(uow.isInTransaction(), true)
    await tx.query('INSERT INTO notes(content) VALUES ($1)', ['ok'])
    return 42
  }, { isolationLevel: 'repeatable read' })

  assert.equal(result, 42)
  assert.equal(uow.isInTransaction(), false)
  assert.equal(fake.getActiveClients(), 0)
  assert.equal(fake.releases[0]?.err, undefined)
  assert.deepEqual(
    fake.calls.map((c) => c.sql),
    ['BEGIN ISOLATION LEVEL REPEATABLE READ', 'INSERT INTO notes(content) VALUES ($1)', 'COMMIT'],
  )

  // 嵌套保存点：内层抛错被外层捕获，不破坏外层提交
  fake.calls.length = 0
  fake.releases.length = 0
  await uow.withTransaction(async (outer) => {
    await outer.query('INSERT INTO outer_t VALUES (1)')
    await assert.rejects(
      () =>
        uow.withTransaction(async (inner) => {
          await inner.query('INSERT INTO inner_bad VALUES (2)')
          throw new Error('inner boom')
        }),
      /inner boom/,
    )
    await outer.query('INSERT INTO outer_t VALUES (3)')
  })

  assert.equal(fake.getActiveClients(), 0)
  assert.equal(fake.releases[0]?.err, undefined)
  assert.deepEqual(
    fake.calls.map((c) => c.sql),
    [
      'BEGIN',
      'INSERT INTO outer_t VALUES (1)',
      'SAVEPOINT sp_1',
      'INSERT INTO inner_bad VALUES (2)',
      'ROLLBACK TO SAVEPOINT sp_1',
      'RELEASE SAVEPOINT sp_1',
      'INSERT INTO outer_t VALUES (3)',
      'COMMIT',
    ],
  )
  assert.equal(new Set(fake.calls.map((c) => c.clientId)).size, 1)

  // 顶层异常：必须 ROLLBACK 且传递真实 Error 触发连接销毁
  fake.calls.length = 0
  fake.releases.length = 0
  await assert.rejects(
    () =>
      uow.withTransaction(async () => {
        throw new Error('outer fail')
      }),
    /outer fail/,
  )
  assert.equal(fake.getActiveClients(), 0)
  assert.deepEqual(fake.calls.map((c) => c.sql), ['BEGIN', 'ROLLBACK'])
  assert.ok((fake.releases[0]?.err as unknown) instanceof Error, '异常退出必须传递真实 Error 给 release()')

  // COMMIT 失败：必须以 Error 销毁连接
  const commitFail = createFakePool(async (sql) => {
    if (sql === 'COMMIT') throw new Error('commit socket closed')
    return { rows: [], rowCount: 0 }
  })
  const uowCommitFail = new PgUnitOfWork(commitFail.pool)
  await assert.rejects(
    () => uowCommitFail.withTransaction(async (tx) => tx.query('SELECT 1')),
    /commit socket closed/,
  )
  assert.ok(commitFail.releases[0]?.err instanceof Error)
  assert.match((commitFail.releases[0]?.err as Error).message, /commit socket closed/)

  // ROLLBACK 失败：仍抛出原始业务错误，但必须传递 rollback Error 销毁连接
  const rollbackFail = createFakePool(async (sql) => {
    if (sql === 'ROLLBACK') throw new Error('rollback socket broken')
    return { rows: [], rowCount: 0 }
  })
  const uowRollbackFail = new PgUnitOfWork(rollbackFail.pool)
  await assert.rejects(
    () =>
      uowRollbackFail.withTransaction(async () => {
        throw new Error('business error')
      }),
    /business error/,
  )
  assert.ok(rollbackFail.releases[0]?.err instanceof Error)
  assert.match((rollbackFail.releases[0]?.err as Error).message, /rollback socket broken/)
})

test('PgUnitOfWork: 禁止并发嵌套 savepoint；嵌套 maxRetries 不重试外层；支持 AbortSignal 与退避上限', async () => {
  // 并发嵌套 savepoint 防护
  const fakeConcurrent = createFakePool(async () => ({ rows: [], rowCount: 0 }))
  const uowConcurrent = new PgUnitOfWork(fakeConcurrent.pool)
  await assert.rejects(
    () =>
      uowConcurrent.withTransaction(async () => {
        await Promise.all([
          uowConcurrent.withTransaction(async (tx) => {
            await new Promise((r) => setTimeout(r, 15))
            await tx.query('SELECT 1')
          }),
          uowConcurrent.withTransaction(async (tx) => {
            await tx.query('SELECT 2')
          }),
        ])
      }),
    /Concurrent nested transactions on the same UnitOfWork context are not supported/,
  )

  // 嵌套事务传 maxRetries 不应触发外层重试
  let outerRuns = 0
  const fakeNestedRetry = createFakePool(async () => ({ rows: [], rowCount: 0 }))
  const uowNestedRetry = new PgUnitOfWork(fakeNestedRetry.pool)
  await assert.rejects(
    () =>
      uowNestedRetry.withTransaction(async () => {
        outerRuns++
        await uowNestedRetry.withTransaction(
          async () => {
            const err = new Error('nested conflict') as Error & { code: string }
            err.code = '40001'
            throw err
          },
          { maxRetries: 5 },
        )
      }),
    /nested conflict/,
  )
  assert.equal(outerRuns, 1)

  // 默认 maxRetries=0 及 NaN/Infinity 钳制为 0
  let noRetryAttempts = 0
  const fakeNoRetry = createFakePool(async (sql) => {
    if (sql === 'SELECT conflict') {
      noRetryAttempts++
      const err = new Error('serialization failure') as Error & { code: string }
      err.code = '40001'
      throw err
    }
    return { rows: [], rowCount: 0 }
  })
  const uowNoRetry = new PgUnitOfWork(fakeNoRetry.pool)
  for (const maxRetries of [undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
    noRetryAttempts = 0
    await assert.rejects(
      () => uowNoRetry.withTransaction((tx) => tx.query('SELECT conflict'), { maxRetries }),
      /serialization failure/,
    )
    assert.equal(noRetryAttempts, 1, `maxRetries=${String(maxRetries)} 不应重试`)
  }

  // 有限 maxRetries 正常工作（受 MAX_PG_TX_RETRIES 上限约束）
  assert.equal(MAX_PG_TX_RETRIES, 10)
  let retryAttempts = 0
  const fakeRetry = createFakePool(async (sql) => {
    if (sql === 'SELECT deadlock') {
      retryAttempts++
      if (retryAttempts < 3) {
        const err = new Error('deadlock detected') as Error & { code: string }
        err.code = '40P01'
        throw err
      }
    }
    return { rows: [{ ok: true }], rowCount: 1 }
  })
  const uowRetry = new PgUnitOfWork(fakeRetry.pool)
  const out = await uowRetry.withTransaction(
    async (tx) => tx.query<{ ok: boolean }>('SELECT deadlock'),
    { maxRetries: 2 },
  )
  assert.equal(retryAttempts, 3)
  assert.equal(out.rows[0]?.ok, true)

  // AbortSignal 已取消时直接中止
  const ac = new AbortController()
  ac.abort(new Error('cancelled by caller'))
  await assert.rejects(
    () => uowRetry.withTransaction(async (tx) => tx.query('SELECT 1'), { signal: ac.signal }),
    /cancelled by caller/,
  )
})

test('migrator: 数字前缀排序、同连接咨询锁、unlock 失败销毁连接、幂等与 checksum 归一化', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pinfolio-mig-test-'))
  try {
    writeFileSync(join(dir, '10_ten.sql'), 'CREATE TABLE t10 (id INT);')
    writeFileSync(join(dir, '2_two.sql'), 'CREATE TABLE t2 (id INT);')
    writeFileSync(join(dir, '0001_one.sql'), 'CREATE TABLE t1 (id INT);')

    const loaded = loadMigrationFiles(dir)
    assert.deepEqual(
      loaded.map((f) => f.version),
      ['0001_one', '2_two', '10_ten'],
    )

    const applied = new Map<string, string>()
    const fake = createFakePool(async (sql, params) => {
      if (sql.includes('pg_advisory_unlock')) {
        return { rows: [{ unlocked: true }], rowCount: 1 }
      }
      if (sql.startsWith('SELECT EXISTS')) {
        return { rows: [{ exists: applied.size > 0 }], rowCount: 1 }
      }
      if (sql.startsWith('SELECT version, checksum')) {
        return {
          rows: [...applied.entries()].map(([version, checksum]) => ({
            version,
            checksum,
            applied_at: new Date().toISOString(),
          })),
          rowCount: applied.size,
        }
      }
      if (sql.startsWith('INSERT INTO schema_migrations')) {
        applied.set(String(params[0]), String(params[1]))
      }
      return { rows: [], rowCount: 0 }
    })

    const r1 = await migratePg(fake.pool, { migrationsDir: dir })
    assert.deepEqual(r1.applied, ['0001_one', '2_two', '10_ten'])
    assert.deepEqual(r1.skipped, [])
    assert.equal(fake.getActiveClients(), 0)
    assert.equal(fake.releases[0]?.err, undefined)

    const lockCall = fake.calls.find((c) => c.sql.includes('pg_advisory_lock'))
    const unlockCall = fake.calls.find((c) => c.sql.includes('pg_advisory_unlock'))
    assert.ok(lockCall && unlockCall, '必须执行 lock 与 unlock')
    assert.equal(lockCall.clientId, unlockCall.clientId, 'lock 与 unlock 必须在同一连接上执行')
    assert.deepEqual(lockCall.params, [PG_MIGRATION_LOCK_KEY])

    // 幂等重跑
    const r2 = await migratePg(fake.pool, { migrationsDir: dir })
    assert.deepEqual(r2.applied, [])
    assert.deepEqual(r2.skipped, ['0001_one', '2_two', '10_ten'])

    // checksum 漂移拒绝
    writeFileSync(join(dir, '2_two.sql'), 'CREATE TABLE t2 (id INT, hacked TEXT);')
    const status = await getPgSchemaStatus(fake.pool, { migrationsDir: dir })
    assert.deepEqual(status.drifted, ['2_two'])
    await assert.rejects(
      () => migratePg(fake.pool, { migrationsDir: dir }),
      /Migration checksum mismatch for "2_two"/,
    )

    // unlock 返回 false 时必须销毁连接并抛错
    const fakeUnlockFalse = createFakePool(async (sql) => {
      if (sql.includes('pg_advisory_unlock')) return { rows: [{ unlocked: false }], rowCount: 1 }
      if (sql.startsWith('SELECT version, checksum')) return { rows: [], rowCount: 0 }
      return { rows: [], rowCount: 0 }
    })
    const emptyDir = mkdtempSync(join(tmpdir(), 'pinfolio-mig-empty-'))
    try {
      await assert.rejects(
        () => migratePg(fakeUnlockFalse.pool, { migrationsDir: emptyDir }),
        /Failed to release migration advisory lock/,
      )
      assert.ok(fakeUnlockFalse.releases[0]?.err instanceof Error, 'unlock=false 必须销毁连接')

      // unlock 抛错 + primaryErr 同时存在时，优先抛 primaryErr 且仍然销毁连接
      const fakeUnlockThrow = createFakePool(async (sql) => {
        if (sql.includes('pg_advisory_unlock')) throw new Error('unlock failed')
        if (sql.startsWith('SELECT version, checksum')) throw new Error('query primary boom')
        return { rows: [], rowCount: 0 }
      })
      await assert.rejects(
        () => migratePg(fakeUnlockThrow.pool, { migrationsDir: emptyDir }),
        /query primary boom/,
      )
      assert.ok(fakeUnlockThrow.releases[0]?.err instanceof Error)
      assert.match((fakeUnlockThrow.releases[0]?.err as Error).message, /unlock failed/)
    } finally {
      rmSync(emptyDir, { recursive: true, force: true })
    }

    // CRLF、裸 CR 与 LF 归一化出相同 checksum
    assert.equal(computeSqlChecksum('SELECT 1;\r\nSELECT 2;\r\n'), computeSqlChecksum('SELECT 1;\nSELECT 2;\n'))
    assert.equal(computeSqlChecksum('SELECT 1;\rSELECT 2;\r'), computeSqlChecksum('SELECT 1;\nSELECT 2;\n'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('零导入副作用 & 模拟 Docker runtime 打包态迁移目录定位', () => {
  const nonExistentDir = join(tmpdir(), `pinfolio-no-sideeffect-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  assert.equal(existsSync(nonExistentDir), false)

  execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '-e',
      [
        "import './server/db/pg/index.ts'",
        "import './server/shared/domain/unit-of-work.ts'",
        "import './server/shared/infrastructure/paths.ts'",
        "import './server/shared/infrastructure/time.ts'",
      ].join(';'),
    ],
    {
      cwd: ROOT,
      env: { ...process.env, PINBOARD_DATA: nonExistentDir },
      stdio: 'pipe',
    },
  )

  assert.equal(existsSync(nonExistentDir), false, '纯导入绝不应触发 mkdirSync 或打开 SQLite')
  assert.ok(existsSync(join(resolveMigrationsDir(), '0001_initial.sql')), '必须定位到 0001_initial.sql')

  // 模拟 Dockerfile runtime 阶段布局：仅含 package.json + dist/server.js + server/db/pg/migrations/
  const runtimeDir = mkdtempSync(join(tmpdir(), 'pinfolio-runtime-layout-'))
  try {
    mkdirSync(join(runtimeDir, 'dist'), { recursive: true })
    mkdirSync(join(runtimeDir, 'server', 'db', 'pg', 'migrations'), { recursive: true })
    writeFileSync(join(runtimeDir, 'package.json'), '{"name":"pinfolio","type":"module"}')
    writeFileSync(join(runtimeDir, 'server', 'db', 'pg', 'migrations', '0001_initial.sql'), 'SELECT 1;')

    const outBundle = join(runtimeDir, 'dist', 'pg-check.mjs')
    // Linux 安装后的 bin/esbuild 可能是原生可执行文件，由 esbuild API 选择平台二进制。
    buildSync({
      absWorkingDir: ROOT,
      entryPoints: ['server/db/pg/migrator.ts'],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node24',
      packages: 'external',
      outfile: outBundle,
    })

    const resolved = execFileSync(
      process.execPath,
      ['-e', `import(${JSON.stringify(pathToFileURL(outBundle).href)}).then(m => console.log(m.resolveMigrationsDir()))`],
      { cwd: runtimeDir, encoding: 'utf8' },
    ).trim()
    assert.equal(resolved, join(runtimeDir, 'server', 'db', 'pg', 'migrations'))
  } finally {
    rmSync(runtimeDir, { recursive: true, force: true })
  }
})

// 只在显式指定的测试库创建 schema，避免无 PG 环境意外连接本机常驻实例。
const pgProbe = process.env.TEST_DATABASE_URL?.trim() ? await probeTestPg() : undefined

test(
  '真实 PG 集成：0001_initial.sql 建表、咨询锁幂等、UnitOfWork 与跨引擎 SHA-256 零差异',
  { skip: pgProbe ? false : 'requires TEST_DATABASE_URL' },
  async () => {
    assert.ok(pgProbe?.baseConfig, pgProbe?.reason)
    await withTestPgSchema(pgProbe.baseConfig, async (pool) => {
      // 1. 首次迁移应用 0001_initial.sql
      const r1 = await migratePg(pool)
      assert.ok(r1.applied.includes('0001_initial'))

      // 2. 并发重跑迁移验证咨询锁与幂等性
      const [c1, c2] = await Promise.all([migratePg(pool), migratePg(pool)])
      assert.deepEqual(c1.applied, [])
      assert.deepEqual(c2.applied, [])
      assert.ok(c1.skipped.includes('0001_initial'))

      // 3. 真实事务提交、回滚与嵌套 savepoint
      const uow = new PgUnitOfWork(pool)
      await uow.withTransaction(async (tx) => {
        await tx.query(
          `INSERT INTO notes (content, pinned, archived, done, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          ['outer-note', true, false, false, '2026-12-26T04:00:00.000Z', '2026-12-26T04:00:00.000Z'],
        )
        await assert.rejects(
          () =>
            uow.withTransaction(async (inner) => {
              await inner.query(
                `INSERT INTO notes (content, pinned, archived, done, created_at, updated_at)
                 VALUES ($1, $2, $3, $4, $5, $6)`,
                ['inner-rolled-back', false, false, false, '2026-12-26T04:00:00.000Z', '2026-12-26T04:00:00.000Z'],
              )
              throw new Error('rollback savepoint')
            }),
          /rollback savepoint/,
        )
      })
      const noteRows = await pool.query<{ content: string; pinned: boolean }>('SELECT content, pinned FROM notes')
      assert.equal(noteRows.rows.length, 1)
      assert.equal(noteRows.rows[0]?.content, 'outer-note')
      assert.equal(noteRows.rows[0]?.pinned, true)
      assert.equal(pool.stats().waitingCount, 0)

      // 4. 跨引擎 SHA-256 零差异（boolean / jsonb / timestamptz / bigint > 2^31 / attachments.state='ready'）
      const bigTs = 1766721600123n
      const bigUid = 4294967299n
      const tsIso = '2026-12-26T04:00:00.123Z'
      await pool.query(
        `INSERT INTO mail_accounts (id, host, username, created_at, updated_at)
         VALUES (1, 'imap.example.com', 'u', $1, $1)`,
        [tsIso],
      )
      await pool.query(
        `INSERT INTO mail_messages (account_id, folder, uid, subject, from_name, from_addr, to_json, date, ts, snippet, unread, flagged, size, synced_at)
         VALUES (1, 'INBOX', $1, 'hi', 'A', 'a@x', $2::jsonb, $3::text, $4, 'snip', true, false, 1234, $5::timestamptz)`,
        [bigUid.toString(), JSON.stringify([{ z: 1, a: 2 }]), tsIso, bigTs.toString(), tsIso],
      )
      const pgMailRow = (await pool.query<Record<string, unknown>>('SELECT * FROM mail_messages WHERE uid = $1', [bigUid.toString()])).rows[0]!
      const sqliteMailRow: Record<string, unknown> = {
        account_id: 1,
        folder: 'INBOX',
        uid: Number(bigUid),
        subject: 'hi',
        from_name: 'A',
        from_addr: 'a@x',
        to_json: JSON.stringify([{ a: 2, z: 1 }]),
        date: tsIso,
        ts: Number(bigTs),
        snippet: 'snip',
        unread: 1,
        flagged: 0,
        size: 1234,
        synced_at: tsIso,
      }
      assert.deepEqual(canonicalizeRow('mail_messages', pgMailRow), canonicalizeRow('mail_messages', sqliteMailRow))
      assert.equal(
        hashCanonicalRows('mail_messages', [pgMailRow]),
        hashCanonicalRows('mail_messages', [sqliteMailRow]),
      )

      await pool.query(
        `INSERT INTO attachments (id, kind, mime, ext, bytes, name, storage, state, created_at)
         VALUES (10, 'image', 'image/png', 'png', 5120, 'pic.png', 'local', 'ready', $1)`,
        [tsIso],
      )
      const pgAttRow = (await pool.query<Record<string, unknown>>('SELECT * FROM attachments WHERE id = 10')).rows[0]!
      assert.equal(pgAttRow.state, 'ready')
      const sqliteAttRow: Record<string, unknown> = {
        id: 10,
        note_id: null,
        kind: 'image',
        mime: 'image/png',
        ext: 'png',
        bytes: 5120,
        name: 'pic.png',
        storage: 'local',
        object_key: null,
        sha256: null,
        created_at: tsIso,
        orphaned_at: null,
      }
      assert.equal(
        hashCanonicalRows('attachments', [pgAttRow]),
        hashCanonicalRows('attachments', [sqliteAttRow]),
      )
    })
  },
)
