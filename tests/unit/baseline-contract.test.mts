import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ALL_SQLITE_V11_TABLES,
  canonicalizeRow,
  extractSqliteV11Digest,
  hashCanonicalRows,
} from '../helpers/migration-verifier.mts'
import {
  createGoldenSqliteV11Fixture,
  GOLDEN_SECRET_B64,
} from '../helpers/sqlite-v11-fixture.mts'

import {
  runBaselineApiContractSuite,
  type BaselineContractFetch,
} from '../helpers/baseline-contract.mts'

export { runBaselineApiContractSuite, type BaselineContractFetch }

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..')

test('PG17 初始 DDL 静态结构校验：覆盖 21 张业务表、关系化表与防坑约束，无 SQLite 专有残留', () => {
  const ddlPath = join(ROOT, 'server', 'db', 'pg', 'migrations', '0001_initial.sql')
  assert.ok(existsSync(ddlPath), '缺少 0001_initial.sql')
  const sql = readFileSync(ddlPath, 'utf8')
  const uncommented = sql.replace(/--.*$/gm, '')

  assert.doesNotMatch(uncommented, /\bAUTOINCREMENT\b/i)
  assert.doesNotMatch(uncommented, /\bPRAGMA\b/i)
  assert.doesNotMatch(uncommented, /\bINTEGER\s+PRIMARY\s+KEY\b/i)
  assert.doesNotMatch(uncommented, /\bdatetime\s*\(/i)

  const requiredTables = [
    ...ALL_SQLITE_V11_TABLES,
    'service_servers',
    'services',
    'service_deployments',
    'service_revisions',
    'host_configs',
    'schema_migrations',
    'background_jobs',
  ]
  for (const tbl of requiredTables) {
    assert.match(
      uncommented,
      new RegExp(`CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+${tbl}\\s*\\(`, 'i'),
      `0001_initial.sql 缺少表定义: ${tbl}`,
    )
  }

  assert.match(uncommented, /GENERATED\s+BY\s+DEFAULT\s+AS\s+IDENTITY/i)
  assert.match(uncommented, /idx_heartbeats_monitor_time_id\s+ON\s+heartbeats\s*\(\s*monitor_id\s*,\s*time\s+DESC\s*,\s*id\s+DESC\s*\)/i)
  assert.match(uncommented, /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+mail_bodies\s*\([\s\S]*?account_id\s+BIGINT\s+NOT\s+NULL\s+REFERENCES\s+mail_accounts\s*\(\s*id\s*\)\s+ON\s+DELETE\s+CASCADE/i)
  assert.match(uncommented, /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+mail_sync_state\s*\([\s\S]*?account_id\s+BIGINT\s+NOT\s+NULL\s+REFERENCES\s+mail_accounts\s*\(\s*id\s*\)\s+ON\s+DELETE\s+CASCADE/i)
  assert.match(uncommented, /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+mail_local_read\s*\([\s\S]*?account_id\s+BIGINT\s+NOT\s+NULL\s+REFERENCES\s+mail_accounts\s*\(\s*id\s*\)\s+ON\s+DELETE\s+CASCADE/i)
  assert.match(uncommented, /state\s+TEXT\s+NOT\s+NULL\s+DEFAULT\s+'ready'\s+CHECK\s*\(\s*state\s+IN\s*\(\s*'pending'\s*,\s*'ready'\s*,\s*'deleting'\s*,\s*'failed'\s*\)\s*\)/i)
})

test('跨引擎对账规范化：SQLite 原始行与模拟 pg 驱动行（boolean/jsonb/Date/bigint）摘要完全一致', () => {
  const sqliteNote = {
    id: 1,
    content: 'hi #pg17',
    pinned: 1,
    archived: 0,
    done: 1,
    asset_id: 2,
    created_at: '2026-12-20T01:02:03.000Z',
    updated_at: '2026-12-20T01:02:03Z',
  }
  const pgNote = {
    id: '1',
    content: 'hi #pg17',
    pinned: true,
    archived: false,
    done: true,
    asset_id: '2',
    created_at: new Date('2026-12-20T01:02:03.000Z'),
    updated_at: new Date('2026-12-20T01:02:03.000Z'),
  }
  assert.deepEqual(canonicalizeRow('notes', sqliteNote), canonicalizeRow('notes', pgNote))
  assert.equal(hashCanonicalRows('notes', [sqliteNote]), hashCanonicalRows('notes', [pgNote]))

  // jsonb 已解析对象 + 键序不同 + float -0 + PG 新增列 attachments.state 忽略
  const sqliteAsset = {
    id: 1,
    name: 'node-a',
    kind: 'vps',
    status: 'active',
    location: '',
    vendor: '',
    serial: '',
    price: -0,
    currency: 'CNY',
    purchased_at: null,
    expires_at: '2026-12-30',
    url: '',
    notes: '',
    custom: '{"z":1,"a":{"d":4,"c":3}}',
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  }
  const pgAsset = {
    id: '1',
    name: 'node-a',
    kind: 'vps',
    status: 'active',
    location: '',
    vendor: '',
    serial: '',
    price: 0,
    currency: 'CNY',
    purchased_at: null,
    expires_at: '2026-12-30',
    url: '',
    notes: '',
    custom: { a: { c: 3, d: 4 }, z: 1 },
    created_at: new Date('2026-12-01T00:00:00.000Z'),
    updated_at: new Date('2026-12-01T00:00:00.000Z'),
  }
  assert.equal(hashCanonicalRows('assets', [sqliteAsset]), hashCanonicalRows('assets', [pgAsset]))

  // attachments.state 为 PG 新增列，必须排除在公共列摘要之外
  const sqliteAtt = {
    id: 1,
    note_id: 1,
    kind: 'image',
    mime: 'image/png',
    ext: 'png',
    bytes: 123,
    name: 'a.png',
    storage: 'local',
    object_key: null,
    sha256: 'abc',
    created_at: '2026-12-01T00:00:00.000Z',
    orphaned_at: null,
  }
  const pgAtt = {
    ...sqliteAtt,
    id: '1',
    note_id: '1',
    bytes: '123',
    state: 'ready',
    created_at: new Date('2026-12-01T00:00:00.000Z'),
  }
  assert.equal(hashCanonicalRows('attachments', [sqliteAtt]), hashCanonicalRows('attachments', [pgAtt]))

  // mail_sync_state.uid_validity 空串（SQLite TEXT）与 '0'（PG BIGINT）一致
  const sqliteSync = {
    account_id: 1,
    folder: 'INBOX',
    uid_validity: '',
    uid_next: 2500000005,
    total: 2,
    unseen: 1,
    done: 1,
    status: 'ok',
    error: '',
    last_sync_at: '2026-12-01T00:00:00.000Z',
    ms: 420,
  }
  const pgSync = {
    ...sqliteSync,
    account_id: '1',
    uid_validity: '0',
    uid_next: '2500000005',
    done: true,
    last_sync_at: new Date('2026-12-01T00:00:00.000Z'),
    ms: '420',
  }
  assert.equal(hashCanonicalRows('mail_sync_state', [sqliteSync]), hashCanonicalRows('mail_sync_state', [pgSync]))
})

test('黄金 SQLite v11 样本：21 表全非空、对账摘要 100% 确定性、外键/密文/附件零违规', (t) => {
  const dir1 = mkdtempSync(join(tmpdir(), 'pinfolio-golden-a-'))
  const dir2 = mkdtempSync(join(tmpdir(), 'pinfolio-golden-b-'))
  const f1 = createGoldenSqliteV11Fixture(dir1)
  const f2 = createGoldenSqliteV11Fixture(dir2)
  t.after(() => {
    f1.close()
    f2.close()
    rmSync(dir1, { recursive: true, force: true })
    rmSync(dir2, { recursive: true, force: true })
  })

  const d1 = extractSqliteV11Digest(f1.db, dir1, f1.secretKey)
  const d2 = extractSqliteV11Digest(f2.db, dir2, f2.secretKey)

  assert.equal(d1.tableCount, 21)
  for (const tbl of ALL_SQLITE_V11_TABLES) {
    assert.ok(d1.tables[tbl].rowCount > 0, `黄金样本表 ${tbl} 不应为空`)
  }

  assert.deepEqual(d1, d2)

  assert.deepEqual(d1.foreignKeys, {
    sqliteViolations: 0,
    orphanMailBodies: 0,
    orphanMailSyncState: 0,
    orphanMailLocalRead: 0,
  })

  // 全部 enc:v1: 密文均可正常解密，且统一使用逻辑位置键 metrics.base
  assert.equal(d1.secrets.totalEncrypted, 7)
  assert.equal(d1.secrets.decryptableCount, 7)
  assert.equal(d1.secrets.failedCount, 0)
  assert.equal(d1.secrets.byLocation['metrics.base'], 1)

  // 附件一致性含正文引用双向对账与 note_id 兼容缓存核对
  assert.deepEqual(d1.attachments, {
    totalRows: 3,
    localRows: 2,
    s3Rows: 1,
    missingLocalFiles: [],
    orphanGraceRows: 2,
    noteAttachmentLinks: 2,
    danglingNoteAttachmentLinks: 0,
    bodyVsLinkMismatch: 0,
    cacheMismatch: 0,
  })
})

test('API 黑盒契约基线（动态基准时钟，零直接查库断言）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pinfolio-contract-'))
  const fixture = createGoldenSqliteV11Fixture(dir, { now: new Date() })
  fixture.close()

  process.env.PINBOARD_DATA = dir
  process.env.SERVICES_FILE = fixture.servicesFile
  process.env.PINBOARD_SECRET = GOLDEN_SECRET_B64
  process.env.PINBOARD_TEST_MODE = '1'

  const { db } = await import('../../server/db.js')
  const { createApp } = await import('../../server/app.js')
  const app = createApp()

  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const authHeaders = { Authorization: `Bearer ${fixture.apiToken}` }
  const req: BaselineContractFetch = (path, init = {}, authed = true) =>
    Promise.resolve(
      app.request(path, {
        ...init,
        headers: {
          ...(authed ? authHeaders : {}),
          ...(init.body ? { 'Content-Type': 'application/json' } : {}),
          ...(init.headers ?? {}),
        },
      }),
    )

  await runBaselineApiContractSuite(req, { expectedOverdueDue: fixture.dueDates.overdue })
})
