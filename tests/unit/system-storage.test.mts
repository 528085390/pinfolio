// Issue #60: Settings 数据导出说明由后端存储能力驱动，严禁硬编码 SQLite 或泄露连接信息。
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  describeStorageCapabilities,
  normalizeDatabaseEngine,
  resolveReportedStorage,
} from '../../shared/system.js'
import { createSystemRoute } from '../../server/shared/interfaces/system-route.js'
import { getDataExportCopy } from '../../web/pages/settings/data-export.js'
import { setLocale } from '../../web/lib/i18n/index.js'

const SENSITIVE_VALUES = [
  'postgres://secret_user:s3cr3t_p4ss@internal-db.example.local:5433/prod_pinfolio',
  'internal-db.example.local',
  '5433',
  'prod_pinfolio',
  'secret_user',
  's3cr3t_p4ss',
  '/srv/pinfolio/private/data',
  'C:\\Users\\secret\\pinboard-data',
]

function withLocaleStub(locale: 'zh' | 'en', fn: () => void): void {
  const prevDoc = (globalThis as any).document
  ;(globalThis as any).document = { documentElement: { lang: '' } }
  try {
    setLocale(locale)
    fn()
  } finally {
    setLocale('zh')
    if (prevDoc === undefined) delete (globalThis as any).document
    else (globalThis as any).document = prevDoc
  }
}

function withPoisonedEnv<T>(fn: () => Promise<T>): Promise<T> {
  const keys = [
    'DATABASE_URL',
    'PGHOST',
    'PGPORT',
    'PGDATABASE',
    'PGUSER',
    'PGPASSWORD',
    'PINBOARD_DATA',
  ] as const
  const prev: Record<string, string | undefined> = {}
  for (const k of keys) prev[k] = process.env[k]

  process.env.DATABASE_URL = 'postgres://secret_user:s3cr3t_p4ss@internal-db.example.local:5433/prod_pinfolio'
  process.env.PGHOST = 'internal-db.example.local'
  process.env.PGPORT = '5433'
  process.env.PGDATABASE = 'prod_pinfolio'
  process.env.PGUSER = 'secret_user'
  process.env.PGPASSWORD = 's3cr3t_p4ss'
  process.env.PINBOARD_DATA = process.platform === 'win32'
    ? 'C:\\Users\\secret\\pinboard-data'
    : '/srv/pinfolio/private/data'

  return fn().finally(() => {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k]
      else process.env[k] = prev[k]
    }
  })
}

function assertNoSensitiveLeak(payload: unknown, context: string): void {
  const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload)
  for (const secret of SENSITIVE_VALUES) {
    assert.equal(
      serialized.includes(secret),
      false,
      `${context} must not leak sensitive value "${secret}"`,
    )
  }
  assert.doesNotMatch(serialized, /postgres(?:ql)?:\/\//i, `${context} must not contain DSN scheme`)
}

test('normalizeDatabaseEngine: recognizes sqlite/postgresql and maps everything else to unknown', () => {
  assert.equal(normalizeDatabaseEngine('sqlite'), 'sqlite')
  assert.equal(normalizeDatabaseEngine(' SQLITE '), 'sqlite')
  assert.equal(normalizeDatabaseEngine('postgresql'), 'postgresql')
  assert.equal(normalizeDatabaseEngine('PostgreSQL'), 'postgresql')
  assert.equal(normalizeDatabaseEngine('unknown'), 'unknown')
  assert.equal(normalizeDatabaseEngine('mysql'), 'unknown')
  assert.equal(normalizeDatabaseEngine(''), 'unknown')
  assert.equal(normalizeDatabaseEngine(null), 'unknown')
  assert.equal(normalizeDatabaseEngine(undefined), 'unknown')
  assert.equal(
    normalizeDatabaseEngine('postgres://secret_user:s3cr3t_p4ss@internal-db.example.local:5433/prod_pinfolio'),
    'unknown',
  )
})

test('describeStorageCapabilities: returns minimal non-sensitive capabilities per engine', () => {
  assert.deepEqual(describeStorageCapabilities('sqlite'), {
    engine: 'sqlite',
    localFile: 'data/pinboard.db',
    jsonExportScope: 'logical-subset',
    backupMethods: ['json-export', 'sqlite-backup'],
  })

  assert.deepEqual(describeStorageCapabilities('postgresql'), {
    engine: 'postgresql',
    localFile: null,
    jsonExportScope: 'logical-subset',
    backupMethods: ['json-export', 'pg-logical-backup', 'database-backup'],
  })

  assert.deepEqual(describeStorageCapabilities('unknown'), {
    engine: 'unknown',
    localFile: null,
    jsonExportScope: 'logical-subset',
    backupMethods: ['json-export'],
  })

  assert.deepEqual(describeStorageCapabilities('mysql'), {
    engine: 'unknown',
    localFile: null,
    jsonExportScope: 'logical-subset',
    backupMethods: ['json-export'],
  })
})

test('resolveReportedStorage: degrades to unknown when database and storage.engine disagree', () => {
  assert.deepEqual(resolveReportedStorage(null), describeStorageCapabilities('unknown'))
  assert.deepEqual(resolveReportedStorage({ database: 'postgresql' }), describeStorageCapabilities('postgresql'))
  assert.deepEqual(
    resolveReportedStorage({
      database: 'sqlite',
      storage: { engine: 'sqlite', localFile: 'data/pinboard.db' },
    }),
    describeStorageCapabilities('sqlite'),
  )
  // Conflict between database and storage.engine must degrade to unknown
  assert.deepEqual(
    resolveReportedStorage({
      database: 'postgresql',
      storage: { engine: 'sqlite', localFile: 'data/pinboard.db' },
    }),
    describeStorageCapabilities('unknown'),
  )
  assert.deepEqual(
    resolveReportedStorage({
      database: 'sqlite',
      storage: { engine: 'postgresql', localFile: null },
    }),
    describeStorageCapabilities('unknown'),
  )
  assert.deepEqual(
    resolveReportedStorage({
      database: 'postgresql',
      storage: { engine: 'unknown', localFile: null },
    }),
    describeStorageCapabilities('unknown'),
  )
  assert.deepEqual(
    resolveReportedStorage({
      database: 'postgres://secret_user:s3cr3t_p4ss@internal-db.example.local:5433/prod_pinfolio',
      storage: { engine: 'postgresql', localFile: null },
    }),
    describeStorageCapabilities('unknown'),
  )
})

test('/api/system/status: reports storage capabilities for sqlite, postgresql, and unknown without env leaks', async () => {
  await withPoisonedEnv(async () => {
    const cases = [
      {
        input: 'sqlite' as const,
        expectedDb: 'sqlite',
        expectedStorage: {
          engine: 'sqlite',
          localFile: 'data/pinboard.db',
          jsonExportScope: 'logical-subset',
          backupMethods: ['json-export', 'sqlite-backup'],
        },
      },
      {
        input: 'postgresql' as const,
        expectedDb: 'postgresql',
        expectedStorage: {
          engine: 'postgresql',
          localFile: null,
          jsonExportScope: 'logical-subset',
          backupMethods: ['json-export', 'pg-logical-backup', 'database-backup'],
        },
      },
      {
        input: 'postgres://secret_user:s3cr3t_p4ss@internal-db.example.local:5433/prod_pinfolio' as any,
        expectedDb: 'unknown',
        expectedStorage: {
          engine: 'unknown',
          localFile: null,
          jsonExportScope: 'logical-subset',
          backupMethods: ['json-export'],
        },
      },
    ]

    for (const tc of cases) {
      const app = createSystemRoute({
        database: tc.input,
        getInstanceId: () => 'inst-test',
        getSchemaVersion: () => (tc.expectedDb === 'postgresql' ? '0014_test' : 23),
      })
      const res = await app.request('/status')
      assert.equal(res.status, 200)
      const body = await res.json() as Record<string, any>
      assert.equal(body.database, tc.expectedDb)
      assert.deepEqual(body.storage, tc.expectedStorage)
      assertNoSensitiveLeak(body, `status(${tc.expectedDb})`)
    }
  })
})

test('getDataExportCopy: zh and en copy matches sqlite, postgresql, and unknown without fabrication or leaks', () => {
  const CJK = /[\u3400-\u9fff]/

  withLocaleStub('zh', () => {
    const sqlite = getDataExportCopy(describeStorageCapabilities('sqlite'))
    assert.equal(sqlite.engine, 'sqlite')
    assert.match(sqlite.summary, /data\/pinboard\.db/)
    assert.match(sqlite.summary, /SQLite/)
    assert.match(sqlite.backupHint, /JSON/)
    assert.match(sqlite.backupHint, /备份/)

    const pg = getDataExportCopy(describeStorageCapabilities('postgresql'))
    assert.equal(pg.engine, 'postgresql')
    assert.match(pg.summary, /PostgreSQL/)
    assert.doesNotMatch(pg.summary + pg.backupHint, /SQLite/i)
    assert.doesNotMatch(pg.summary + pg.backupHint, /pinboard\.db/i)
    assert.match(pg.backupHint, /逻辑数据子集/)
    assert.match(pg.backupHint, /恢复路径/)
    assert.match(pg.backupHint, /备份/)

    const unknown = getDataExportCopy(null)
    assert.equal(unknown.engine, 'unknown')
    assert.doesNotMatch(unknown.summary + unknown.backupHint, /SQLite/i)
    assert.doesNotMatch(unknown.summary + unknown.backupHint, /PostgreSQL/i)
    assert.doesNotMatch(unknown.summary + unknown.backupHint, /pinboard\.db/i)
    assert.match(unknown.summary, /无法确认/)

    // Tampered localFile (e.g. absolute path or DSN) must never be echoed
    const tampered = getDataExportCopy({
      engine: 'sqlite',
      localFile: '/srv/pinfolio/private/data/pinboard.db' as any,
    })
    assert.match(tampered.summary, /data\/pinboard\.db/)
    assertNoSensitiveLeak(tampered, 'tampered sqlite localFile (zh)')
    assert.equal(tampered.summary.includes('/srv/pinfolio/private'), false)
  })

  withLocaleStub('en', () => {
    const sqlite = getDataExportCopy(describeStorageCapabilities('sqlite'))
    assert.equal(sqlite.engine, 'sqlite')
    assert.match(sqlite.summary, /data\/pinboard\.db/)
    assert.match(sqlite.summary, /SQLite/)
    assert.equal(CJK.test(sqlite.summary + sqlite.backupHint), false)

    const pg = getDataExportCopy(describeStorageCapabilities('postgresql'))
    assert.equal(pg.engine, 'postgresql')
    assert.match(pg.summary, /PostgreSQL/)
    assert.doesNotMatch(pg.summary + pg.backupHint, /SQLite/i)
    assert.doesNotMatch(pg.summary + pg.backupHint, /pinboard\.db/i)
    assert.match(pg.backupHint, /logical subset/i)
    assert.match(pg.backupHint, /restore path/i)
    assert.match(pg.backupHint, /Backups/i)
    assert.equal(CJK.test(pg.summary + pg.backupHint), false)

    const unknown = getDataExportCopy({ engine: 'unknown' })
    assert.equal(unknown.engine, 'unknown')
    assert.doesNotMatch(unknown.summary + unknown.backupHint, /SQLite/i)
    assert.doesNotMatch(unknown.summary + unknown.backupHint, /PostgreSQL/i)
    assert.doesNotMatch(unknown.summary + unknown.backupHint, /pinboard\.db/i)
    assert.equal(CJK.test(unknown.summary + unknown.backupHint), false)
  })
})
