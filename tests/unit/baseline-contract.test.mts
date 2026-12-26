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

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..')

export type BaselineContractFetch = (
  path: string,
  init?: RequestInit,
  authed?: boolean,
) => Promise<Response>

/**
 * 存储引擎无关的黑盒 HTTP API 契约套件。
 * 当前在 SQLite v11 黄金样本上运行，后续 R1–R4 可直接对 PG17 实例复用本函数验收零回退。
 */
export async function runBaselineApiContractSuite(
  req: BaselineContractFetch,
  ctx: { expectedOverdueDue: string },
): Promise<void> {
  // 1. 鉴权契约
  assert.equal((await req('/api/assets', {}, false)).status, 401)
  assert.equal((await req('/api/auth/state', {}, false)).status, 200)
  const assetsRes = await req('/api/assets')
  assert.equal(assetsRes.status, 200)
  const assetsBody = await assetsRes.json()
  assert.ok(Array.isArray(assetsBody) && assetsBody.length === 4)

  // 2. 出站策略契约：代理模式真实生效、凭据脱敏、禁止泄露明文与密文
  const outboundRes = await req('/api/outbound')
  assert.equal(outboundRes.status, 200)
  const outboundRaw = await outboundRes.text()
  assert.ok(!outboundRaw.includes('golden-proxy-pass'), '出站接口绝不能泄露明文代理密码')
  assert.ok(!outboundRaw.includes('enc:v1:'), '出站接口绝不能泄露原始密文')
  const outboundBody = JSON.parse(outboundRaw)
  assert.equal(outboundBody.mode, 'proxy')
  assert.equal(outboundBody.proxy?.protocol, 'socks5h')
  assert.equal(outboundBody.proxy?.hasPassword, true)

  // 3. F1 续费工作台：多币种汇总、invalid 日期分桶与幂等续费
  const renewalsRes = await req('/api/renewals')
  assert.equal(renewalsRes.status, 200)
  const renewalsBody = await renewalsRes.json()
  assert.equal(renewalsBody.total, 4)
  assert.equal(renewalsBody.counts.invalid, 1)
  assert.equal(renewalsBody.counts.overdue, 1)
  assert.equal(renewalsBody.counts.week, 1)
  assert.equal(renewalsBody.counts.month, 1)
  assert.equal(renewalsBody.missingPrice, 1)
  assert.deepEqual(renewalsBody.subtotals, { CNY: 170, USD: 12 })

  const renewPayload = {
    expectedDue: ctx.expectedOverdueDue,
    newDue: '2099-12-20',
    requestId: 'req-contract-replay-01',
    noteContent: '契约测试续费记录 #pg17',
    currency: 'CNY',
    amountMinor: 12000,
  }
  const r1 = await req('/api/assets/1/renewals', { method: 'POST', body: JSON.stringify(renewPayload) })
  assert.equal(r1.status, 200)
  const r1Body = await r1.json()
  const r2 = await req('/api/assets/1/renewals', { method: 'POST', body: JSON.stringify(renewPayload) })
  assert.equal(r2.status, 200)
  assert.deepEqual(await r2.json(), r1Body)
  const rConflict = await req('/api/assets/1/renewals', {
    method: 'POST',
    body: JSON.stringify({ ...renewPayload, amountMinor: 99999 }),
  })
  assert.equal(rConflict.status, 409)

  // 4. 便签与共享附件（纯 HTTP 黑盒校验：删一篇便签绝不误删仍被引用的共享附件 1）
  assert.equal((await req('/api/attachments/1')).status, 200)
  assert.equal((await req('/api/notes/2', { method: 'DELETE' })).status, 200)
  assert.equal((await req('/api/attachments/1')).status, 200)
  const notesRes = await req('/api/notes')
  assert.equal(notesRes.status, 200)
  const notesBody = await notesRes.json()
  const noteItems = Array.isArray(notesBody) ? notesBody : (notesBody.notes ?? notesBody.items ?? [])
  assert.ok(noteItems.some((n: any) => n.id === 1), '便签 1 仍应存在')
  assert.ok(!noteItems.some((n: any) => n.id === 2), '便签 2 应已删除')

  // 5. F2 服务影响查询：诊断边界条目 + 精确 healthy/down/unknown 状态断言
  const impactGwRes = await req('/api/services/impact?kind=service&id=api-gw')
  assert.equal(impactGwRes.status, 200)
  const impactGw = await impactGwRes.json()
  assert.ok(impactGw.warnings.includes('ledger_incomplete'))
  assert.ok(impactGw.unresolved.some((i: any) => i.code === 'unknown_monitor' && i.ref === '9999'))
  assert.equal(impactGw.deployments.length, 2)
  assert.ok(impactGw.deployments.every((d: any) => d.singleReplica === false))
  const depA = impactGw.deployments.find((d: any) => d.server === 'node-a')
  const depB = impactGw.deployments.find((d: any) => d.server === 'node-b')
  assert.equal(depA?.status, 'healthy')
  assert.equal(depB?.status, 'down')

  const impactBatchRes = await req('/api/services/impact?kind=service&id=batch-job')
  assert.equal(impactBatchRes.status, 200)
  const impactBatch = await impactBatchRes.json()
  assert.equal(impactBatch.deployments.length, 1)
  assert.equal(impactBatch.deployments[0].singleReplica, true)
  assert.equal(impactBatch.deployments[0].status, 'unknown')

  // 6. 观测列表与 24h 可用率（含暂停项）
  const monitorsRes = await req('/api/monitors')
  assert.equal(monitorsRes.status, 200)
  const monitorsBody = await monitorsRes.json()
  const flatMonitors = (monitorsBody.groups ?? []).flatMap((g: any) => g.monitors ?? [])
  assert.equal(monitorsBody.summary.total, 4)
  assert.equal(monitorsBody.summary.paused, 1)
  assert.equal(flatMonitors.length, 4)
  assert.ok(flatMonitors.some((m: any) => m.id === 4 && m.active === false))
  const mon1 = flatMonitors.find((m: any) => m.id === 1)
  assert.ok(mon1)
  assert.ok(typeof mon1.uptime24 === 'number')

  // 7. 邮件账号（不泄露明文密码）与本地只读缓存（超大 UID）
  const mailAcctsRes = await req('/api/mail/accounts')
  assert.equal(mailAcctsRes.status, 200)
  const mailAccts = await mailAcctsRes.json()
  const acctList = Array.isArray(mailAccts) ? mailAccts : mailAccts.accounts
  assert.ok(Array.isArray(acctList) && acctList.length === 1)
  assert.ok(!JSON.stringify(acctList).includes('golden-imap-app-password'))

  const mailMsgsRes = await req('/api/mail/messages?account=1&folder=INBOX&limit=20')
  assert.equal(mailMsgsRes.status, 200)
  const mailMsgsBody = await mailMsgsRes.json()
  assert.ok(Array.isArray(mailMsgsBody.items) && mailMsgsBody.items.length === 2)
  assert.ok(mailMsgsBody.items.some((m: any) => Number(m.uid) > 2 ** 31))

  // 8. 主机指标查询
  const hostsRes = await req('/api/hosts')
  assert.equal(hostsRes.status, 200)
  const hostsBody = await hostsRes.json()
  assert.ok(Array.isArray(hostsBody.hosts) && hostsBody.hosts.length === 2)

  // 9. 本地备份执行与清单校验
  const backupRunRes = await req('/api/backup/run', {
    method: 'POST',
    body: JSON.stringify({ only: 'local' }),
  })
  assert.equal(backupRunRes.status, 200)
  const backupRunBody = await backupRunRes.json()
  assert.equal(backupRunBody.ok, true)
  const backupListBody = await (await req('/api/backup/local')).json()
  const backupFile = backupListBody.files?.[0]?.name
  assert.ok(backupFile, '本地备份应生成至少 1 份备份包')
  const manifestRes = await req(`/api/backup/local/${encodeURIComponent(backupFile)}/manifest`)
  assert.equal(manifestRes.status, 200)
  const manifest = await manifestRes.json()
  assert.ok(Array.isArray(manifest.members) && manifest.members.length > 0)
  assert.ok(manifest.members.some((m: any) => m.name === 'pinboard.db'))
}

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
