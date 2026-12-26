import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  computeSqlChecksum,
  DEFAULT_PG_CONNECTION_TIMEOUT_MS,
  DEFAULT_PG_IDLE_TIMEOUT_MS,
  DEFAULT_PG_POOL_MAX,
  DEFAULT_PG_STATEMENT_TIMEOUT_MS,
  describePgConfig,
  getPgSchemaStatus,
  loadMigrationFiles,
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

function createFakePool(
  handler: (sql: string, params: readonly unknown[], clientId: number) => QueryResult<any> | Promise<QueryResult<any>>,
) {
  let nextClientId = 1
  const calls: FakeQueryCall[] = []
  let activeClients = 0
  let releasedClients = 0

  const pool: Pick<PgPoolHandle, 'query' | 'withClient'> = {
    async query<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<QueryResult<T>> {
      calls.push({ clientId: 0, sql, params })
      return handler(sql, params, 0) as Promise<QueryResult<T>>
    },
    async withClient<T>(fn: (client: PgClientHandle) => Promise<T>): Promise<T> {
      const clientId = nextClientId++
      activeClients++
      const client: PgClientHandle = {
        async query<R = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<QueryResult<R>> {
          calls.push({ clientId, sql, params })
          return handler(sql, params, clientId) as Promise<QueryResult<R>>
        },
        release(): void {
          // managed below
        },
      }
      try {
        return await fn(client)
      } finally {
        activeClients--
        releasedClients++
      }
    },
  }

  return {
    pool,
    calls,
    getActiveClients: () => activeClients,
    getReleasedClients: () => releasedClients,
  }
}

test('pg config: 默认值、DATABASE_URL 与离散 PG* 环境变量解析', () => {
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
  assert.deepEqual(parsed.ssl, { rejectUnauthorized: false })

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

test('pg config: redactDatabaseUrl 严格脱敏密码与敏感查询参数', () => {
  const url = 'postgresql://alice:p%40ssword123@example.com:5432/mydb?password=rawpass&sslpassword=keypass&sslmode=verify-full'
  const redacted = redactDatabaseUrl(url)
  assert.equal(redacted.includes('p%40ssword123'), false)
  assert.equal(redacted.includes('rawpass'), false)
  assert.equal(redacted.includes('keypass'), false)
  assert.equal(redacted.includes('***'), true)
  assert.equal(redacted.includes('sslmode=verify-full'), true)

  const malformed = 'postgres://bob:mySecret@not a valid url?password=oops'
  const redactedMalformed = redactDatabaseUrl(malformed)
  assert.equal(redactedMalformed.includes('mySecret'), false)
  assert.equal(redactedMalformed.includes('oops'), false)
  assert.equal(redactedMalformed.includes('***'), true)
})

test('PgUnitOfWork: 顶层提交、回滚、隔离级别与嵌套 SAVEPOINT', async () => {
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
  assert.equal(fake.getReleasedClients(), 1)
  assert.deepEqual(
    fake.calls.map((c) => c.sql),
    ['BEGIN ISOLATION LEVEL REPEATABLE READ', 'INSERT INTO notes(content) VALUES ($1)', 'COMMIT'],
  )

  // 嵌套保存点：内层抛错被外层捕获，不破坏外层提交
  fake.calls.length = 0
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
  // 所有语句必须共用同一个 clientId
  const uniqueClients = new Set(fake.calls.map((c) => c.clientId))
  assert.equal(uniqueClients.size, 1)

  // 顶层异常：必须 ROLLBACK 且释放连接
  fake.calls.length = 0
  await assert.rejects(
    () =>
      uow.withTransaction(async () => {
        throw new Error('outer fail')
      }),
    /outer fail/,
  )
  assert.equal(fake.getActiveClients(), 0)
  assert.deepEqual(fake.calls.map((c) => c.sql), ['BEGIN', 'ROLLBACK'])
})

test('PgUnitOfWork: 40001 / 40P01 瞬态并发冲突仅在开启 maxRetries 时重试', async () => {
  let attempts = 0
  const fakeNoRetry = createFakePool(async (sql) => {
    if (sql === 'SELECT conflict') {
      attempts++
      const err = new Error('serialization failure') as Error & { code: string }
      err.code = '40001'
      throw err
    }
    return { rows: [], rowCount: 0 }
  })
  const uowNoRetry = new PgUnitOfWork(fakeNoRetry.pool)
  await assert.rejects(
    () => uowNoRetry.withTransaction((tx) => tx.query('SELECT conflict')),
    /serialization failure/,
  )
  assert.equal(attempts, 1, '默认 maxRetries=0 不应自动重试')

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
  assert.equal(fakeRetry.getActiveClients(), 0)
})

test('migrator: 数字前缀排序、同连接咨询锁、幂等重跑与 checksum 漂移拒绝', async () => {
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

    // 第一次执行
    const r1 = await migratePg(fake.pool, { migrationsDir: dir })
    assert.deepEqual(r1.applied, ['0001_one', '2_two', '10_ten'])
    assert.deepEqual(r1.skipped, [])
    assert.equal(fake.getActiveClients(), 0)

    const lockCall = fake.calls.find((c) => c.sql.includes('pg_advisory_lock'))
    const unlockCall = fake.calls.find((c) => c.sql.includes('pg_advisory_unlock'))
    assert.ok(lockCall && unlockCall, '必须执行 lock 与 unlock')
    assert.equal(lockCall.clientId, unlockCall.clientId, 'lock 与 unlock 必须在同一连接上执行')
    assert.deepEqual(lockCall.params, [PG_MIGRATION_LOCK_KEY])

    // 第二次执行 100% 幂等
    const r2 = await migratePg(fake.pool, { migrationsDir: dir })
    assert.deepEqual(r2.applied, [])
    assert.deepEqual(r2.skipped, ['0001_one', '2_two', '10_ten'])

    // 篡改磁盘 SQL 触发 checksum 漂移拒绝
    writeFileSync(join(dir, '2_two.sql'), 'CREATE TABLE t2 (id INT, hacked TEXT);')
    const status = await getPgSchemaStatus(fake.pool, { migrationsDir: dir })
    assert.deepEqual(status.drifted, ['2_two'])
    await assert.rejects(
      () => migratePg(fake.pool, { migrationsDir: dir }),
      /Migration checksum mismatch for "2_two"/,
    )

    // CRLF 与 LF 计算出相同 checksum
    assert.equal(computeSqlChecksum('SELECT 1;\r\nSELECT 2;\r\n'), computeSqlChecksum('SELECT 1;\nSELECT 2;\n'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('零导入副作用：导入 server/db/pg/* 与 unit-of-work 绝不创建数据目录或 SQLite 库', () => {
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
})

// ── 真实 PostgreSQL 集成测试（仅当 TEST_DATABASE_URL 或默认本机测试 PG 可连时执行） ──
const pgProbe = await probeTestPg()

test(
  '真实 PG 集成：0001_initial.sql 建表、咨询锁幂等、UnitOfWork 与跨引擎 SHA-256 零差异',
  { skip: pgProbe.available ? false : pgProbe.reason },
  async () => {
    await withTestPgSchema(pgProbe.baseConfig!, async (pool) => {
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
         VALUES (1, 'INBOX', $1, 'hi', 'A', 'a@x', $2::jsonb, $3, $4, 'snip', true, false, 1234, $3)`,
        [bigUid.toString(), JSON.stringify([{ z: 1, a: 2 }]), tsIso, bigTs.toString()],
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
