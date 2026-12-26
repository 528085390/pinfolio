import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ALL_SQLITE_V11_TABLES,
  extractSqliteV11Digest,
} from '../helpers/migration-verifier.mts'
import {
  createGoldenSqliteV11Fixture,
  GOLDEN_SECRET_B64,
} from '../helpers/sqlite-v11-fixture.mts'

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..')

test('PG17 初始 DDL 静态结构校验：覆盖 21 张业务表、关系化表与防坑约束，无 SQLite 专有残留', () => {
  const ddlPath = join(ROOT, 'server', 'db', 'pg', 'migrations', '0001_initial.sql')
  assert.ok(existsSync(ddlPath), '缺少 0001_initial.sql')
  const sql = readFileSync(ddlPath, 'utf8')
  const uncommented = sql.replace(/--.*$/gm, '')

  // 严禁残留 SQLite 专有语法
  assert.doesNotMatch(uncommented, /\bAUTOINCREMENT\b/i)
  assert.doesNotMatch(uncommented, /\bPRAGMA\b/i)
  assert.doesNotMatch(uncommented, /\bINTEGER\s+PRIMARY\s+KEY\b/i)
  assert.doesNotMatch(uncommented, /\bdatetime\s*\(/i)

  // 全部 21 张 SQLite v11 表 + 关系化/系统元信息表必须存在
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

  // 关键 PG17 防坑契约
  assert.match(uncommented, /GENERATED\s+BY\s+DEFAULT\s+AS\s+IDENTITY/i)
  assert.match(uncommented, /idx_heartbeats_monitor_time_id\s+ON\s+heartbeats\s*\(\s*monitor_id\s*,\s*time\s+DESC\s*,\s*id\s+DESC\s*\)/i)
  assert.match(uncommented, /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+mail_bodies\s*\([\s\S]*?account_id\s+BIGINT\s+NOT\s+NULL\s+REFERENCES\s+mail_accounts\s*\(\s*id\s*\)\s+ON\s+DELETE\s+CASCADE/i)
  assert.match(uncommented, /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+mail_sync_state\s*\([\s\S]*?account_id\s+BIGINT\s+NOT\s+NULL\s+REFERENCES\s+mail_accounts\s*\(\s*id\s*\)\s+ON\s+DELETE\s+CASCADE/i)
  assert.match(uncommented, /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+mail_local_read\s*\([\s\S]*?account_id\s+BIGINT\s+NOT\s+NULL\s+REFERENCES\s+mail_accounts\s*\(\s*id\s*\)\s+ON\s+DELETE\s+CASCADE/i)
  assert.match(uncommented, /state\s+TEXT\s+NOT\s+NULL\s+DEFAULT\s+'ready'\s+CHECK\s*\(\s*state\s+IN\s*\(\s*'pending'\s*,\s*'ready'\s*,\s*'deleting'\s*,\s*'failed'\s*\)\s*\)/i)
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

  // 两次独立生成必须产出完全一致的对账摘要
  assert.deepEqual(d1, d2)

  // 外键与新增邮件孤儿检查全零违规
  assert.deepEqual(d1.foreignKeys, {
    sqliteViolations: 0,
    orphanMailBodies: 0,
    orphanMailSyncState: 0,
    orphanMailLocalRead: 0,
  })

  // 全部 enc:v1: 密文均可正常解密（mail password/proxy + SSH 三元组 + outboundProxy + metrics base = 7）
  assert.equal(d1.secrets.totalEncrypted, 7)
  assert.equal(d1.secrets.decryptableCount, 7)
  assert.equal(d1.secrets.failedCount, 0)

  // 附件本地文件完整、共享关系一致、无悬挂引用
  assert.deepEqual(d1.attachments, {
    totalRows: 3,
    localRows: 2,
    s3Rows: 1,
    missingLocalFiles: [],
    orphanGraceRows: 2,
    noteAttachmentLinks: 2,
    danglingNoteAttachmentLinks: 0,
  })
})

test('API 黑盒契约基线：鉴权、F1 续费、共享附件、F2 影响、观测、邮件、主机指标与本地备份清单', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pinfolio-contract-'))
  const fixture = createGoldenSqliteV11Fixture(dir)
  fixture.close()

  process.env.PINBOARD_DATA = dir
  process.env.SERVICES_FILE = fixture.servicesFile
  process.env.PINBOARD_SECRET = GOLDEN_SECRET_B64
  process.env.PINBOARD_TEST_MODE = '1'

  const { db, get, all } = await import('../../server/db.js')
  const { createApp } = await import('../../server/app.js')
  const app = createApp()

  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const authHeaders = { Authorization: `Bearer ${fixture.apiToken}` }
  const req = (path: string, init: RequestInit = {}, authed = true) =>
    app.request(path, {
      ...init,
      headers: {
        ...(authed ? authHeaders : {}),
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers ?? {}),
      },
    })

  // 1. 鉴权契约
  assert.equal((await req('/api/assets', {}, false)).status, 401)
  assert.equal((await req('/api/auth/state', {}, false)).status, 200)
  const assetsRes = await req('/api/assets')
  assert.equal(assetsRes.status, 200)
  const assetsBody = await assetsRes.json()
  assert.ok(Array.isArray(assetsBody) && assetsBody.length === 4)

  // 2. F1 续费工作台：多币种汇总、invalid 日期分桶与幂等续费
  const renewalsRes = await req('/api/renewals')
  assert.equal(renewalsRes.status, 200)
  const renewalsBody = await renewalsRes.json()
  assert.equal(renewalsBody.total, 4)
  assert.equal(renewalsBody.counts.invalid, 1)
  assert.equal(renewalsBody.missingPrice, 1)
  assert.deepEqual(renewalsBody.subtotals, { CNY: 170, USD: 12 })

  const renewPayload = {
    expectedDue: '2026-12-20',
    newDue: '2027-12-20',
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

  // 3. 便签与共享附件：删一篇便签绝不误删仍被另一篇引用的附件 1
  const attBefore = await req('/api/attachments/1')
  assert.equal(attBefore.status, 200)
  const delNote = await req('/api/notes/2', { method: 'DELETE' })
  assert.equal(delNote.status, 200)
  const attAfter = await req('/api/attachments/1')
  assert.equal(attAfter.status, 200)
  const attRow = get<{ orphaned_at: string | null }>('SELECT orphaned_at FROM attachments WHERE id = 1')
  assert.equal(attRow?.orphaned_at, null)
  const remainingLinks = all<{ note_id: number }>('SELECT note_id FROM note_attachments WHERE attachment_id = 1')
  assert.deepEqual(remainingLinks.map((r) => r.note_id), [1])

  // 4. F2 服务影响查询：诊断边界条目 + 多副本/单副本
  const impactGwRes = await req('/api/services/impact?kind=service&id=api-gw')
  assert.equal(impactGwRes.status, 200)
  const impactGw = await impactGwRes.json()
  assert.ok(impactGw.warnings.includes('ledger_incomplete'))
  assert.ok(impactGw.unresolved.some((i: any) => i.code === 'unknown_monitor' && i.ref === '9999'))
  assert.equal(impactGw.deployments.length, 2)
  assert.ok(impactGw.deployments.every((d: any) => d.singleReplica === false))
  assert.ok(impactGw.deployments.every((d: any) => ['healthy', 'down', 'unknown'].includes(d.status)))

  const impactBatchRes = await req('/api/services/impact?kind=service&id=batch-job')
  assert.equal(impactBatchRes.status, 200)
  const impactBatch = await impactBatchRes.json()
  assert.equal(impactBatch.deployments.length, 1)
  assert.equal(impactBatch.deployments[0].singleReplica, true)
  assert.equal(impactBatch.deployments[0].status, 'unknown')

  // 5. 观测列表与 24h 可用率（含暂停项）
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

  // 6. 邮件账号（不泄露明文密码）与本地只读缓存（超大 UID）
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

  // 7. 主机指标查询
  const hostsRes = await req('/api/hosts')
  assert.equal(hostsRes.status, 200)
  const hostsBody = await hostsRes.json()
  assert.ok(Array.isArray(hostsBody.hosts) && hostsBody.hosts.length === 2)

  // 8. 本地备份执行与清单校验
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
})
