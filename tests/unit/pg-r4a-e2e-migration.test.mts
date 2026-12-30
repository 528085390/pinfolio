import { realPg } from './pg-availability.mts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { gunzipSync, gzipSync } from 'node:zlib'
import { createPgHonoApp } from '../../server/bootstrap/pg-app.js'
import { createPgAppContainer } from '../../server/bootstrap/pg-container.js'
import { collectPgBackup } from '../../server/contexts/backup/infrastructure/pg-backup-collect.js'
import { restorePgBackup } from '../../server/contexts/backup/infrastructure/pg-backup-restore.js'
import { createTar, readTar } from '../../server/contexts/backup/infrastructure/tar.js'
import { PgUnitOfWork, type PgConfig } from '../../server/db/pg/index.js'
import { migrateSqliteToPg } from '../../server/db/pg/migrate-from-sqlite.js'
import {
  compareMigrationDigests,
  extractPgDigest,
  PG_IDENTITY_TABLES,
} from '../../server/db/pg/verify-migration.js'
import { extractSqliteV11Digest } from '../helpers/migration-verifier.mts'
import { probeTestPg, withTempPgCluster, withTestPgSchema } from '../helpers/pg-test-harness.mts'
import {
  createGoldenSqliteV11Fixture,
  GOLDEN_API_TOKEN,
  GOLDEN_NOW_ISO,
} from '../helpers/sqlite-v11-fixture.mts'
import { runBaselineApiContractSuite } from '../helpers/baseline-contract.mts'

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

test('PG17 R4-A 端到端黄金迁库、零差异对账、全栈契约与备份恢复闭环', realPg, async () => {
  const deterministicDir = mkdtempSync(join(tmpdir(), 'pinfolio-r4a-det-'))
  const liveDir = mkdtempSync(join(tmpdir(), 'pinfolio-r4a-live-'))
  const backupOutDir = mkdtempSync(join(tmpdir(), 'pinfolio-r4a-bak-'))
  const restoreFilesDir = mkdtempSync(join(tmpdir(), 'pinfolio-r4a-rst-'))

  const detFixture = createGoldenSqliteV11Fixture(deterministicDir, {
    now: new Date(GOLDEN_NOW_ISO),
  })
  const liveFixture = createGoldenSqliteV11Fixture(liveDir, {
    now: new Date(),
  })

  try {
    await runWithRealPg(async (baseConfig) => {
      // ==================================================================
      // Part A: 固定 GOLDEN_NOW_ISO 确定性迁库与 100% 零差异对账 + 全 12 表序列校准
      // ==================================================================
      await withTestPgSchema(baseConfig, async (pool) => {
        const dry = await migrateSqliteToPg({
          sqlitePath: detFixture.dbPath,
          dataDir: detFixture.dir,
          pool,
          secretKey: detFixture.secretKey,
          dryRun: true,
        })
        assert.equal(dry.dryRun, true)
        assert.equal(dry.userVersion >= 11, true)
        assert.equal(dry.servicesImported, true)
        assert.equal(dry.metricsImported, true)

        const mig = await migrateSqliteToPg({
          sqlitePath: detFixture.dbPath,
          dataDir: detFixture.dir,
          pool,
          secretKey: detFixture.secretKey,
        })
        assert.equal(mig.dryRun, false)
        assert.equal(mig.servicesImported, true)
        assert.equal(mig.metricsImported, true)
        assert.equal(mig.sequencesCalibrated.length, PG_IDENTITY_TABLES.length)
        assert.ok(mig.servicesDiagnostics && mig.servicesDiagnostics.keptServices >= 1)
        assert.ok((mig.metricsHostsCount ?? 0) >= 1)

        const sqliteDigest = extractSqliteV11Digest(
          detFixture.db,
          detFixture.dir,
          detFixture.secretKey,
        )
        const pgDigest = await extractPgDigest(pool, detFixture.dir, detFixture.secretKey)
        const cmp = compareMigrationDigests(sqliteDigest, pgDigest)
        assert.equal(
          cmp.ok,
          true,
          `确定性迁库必须 100% 零差异，实际差异: ${JSON.stringify(cmp.mismatches, null, 2)}`,
        )
        assert.equal(cmp.summary.tablesMatched, 21)
        assert.equal(pgDigest.secrets.failedCount, 0)

        // 校验全部 38 张 IDENTITY 表序列已校准（插入新行 id > max_old_id，零 23505）
        const seqChecks: Array<{ tbl: string; sql: string; params: unknown[] }> = [
          { tbl: 'tags', sql: 'INSERT INTO tags (name, color) VALUES ($1, $2) RETURNING id', params: ['r4a-seq-tag', '#123456'] },
          { tbl: 'field_defs', sql: 'INSERT INTO field_defs (key, label) VALUES ($1, $2) RETURNING id', params: ['r4a_seq_field', 'Seq Field'] },
          { tbl: 'assets', sql: 'INSERT INTO assets (name, created_at, updated_at) VALUES ($1, NOW(), NOW()) RETURNING id', params: ['r4a-seq-asset'] },
          { tbl: 'notes', sql: 'INSERT INTO notes (content, created_at, updated_at) VALUES ($1, NOW(), NOW()) RETURNING id', params: ['r4a-seq-note'] },
          { tbl: 'attachments', sql: "INSERT INTO attachments (mime, ext, bytes, created_at) VALUES ('text/plain', 'txt', 1, NOW()) RETURNING id", params: [] },
          { tbl: 'asset_renewals', sql: "INSERT INTO asset_renewals (asset_name, old_due, new_due, paid_at, request_id, created_at) VALUES ('seq', '2026-01-01', '2027-01-01', '2026-01-01', 'r4a-seq-req', NOW()) RETURNING id", params: [] },
          { tbl: 'monitors', sql: "INSERT INTO monitors (name, type, created_at, updated_at) VALUES ($1, 'http', NOW(), NOW()) RETURNING id", params: ['r4a-seq-mon'] },
          { tbl: 'heartbeats', sql: "INSERT INTO heartbeats (monitor_id, status, time) VALUES (1, 1, NOW()) RETURNING id", params: [] },
          { tbl: 'incidents', sql: "INSERT INTO incidents(monitor_id,kind,opened_at,last_at) VALUES (1,'down',NOW(),NOW()) RETURNING id", params: [] },
          { tbl: 'agent_tokens', sql: "INSERT INTO agent_tokens(name,token_hash,scopes,created_at,expires_at) VALUES ('test',repeat('a',64),'notes:read',1,2) RETURNING id", params: [] },
          { tbl: 'tasks', sql: "INSERT INTO tasks(title,created_by_kind,created_by_id,created_at,updated_at) VALUES ('seq','owner','owner',NOW(),NOW()) RETURNING id", params: [] },
          { tbl: 'task_activities', sql: "INSERT INTO task_activities(task_id,actor_kind,actor_id,actor_name,action,to_status,task_version,request_id,created_at) SELECT MAX(id),'owner','owner','owner','create','todo',1,'seq',NOW() FROM tasks RETURNING id", params: [] },
          { tbl: 'queue_attempts', sql: "INSERT INTO queue_attempts(task_id,agent_id,worker_id_opaque,attempt_no,lease_id_hash,fencing_epoch,lease_until,last_heartbeat,state,created_at,finished_at) SELECT (SELECT MAX(id) FROM tasks),(SELECT MAX(id) FROM agent_tokens),'r4a-seq-w',1,repeat('b',64),1,NOW(),NOW(),'cancelled',NOW(),NOW() RETURNING id", params: [] },
          { tbl: 'projects', sql: "INSERT INTO projects(name,created_at,updated_at) VALUES ('r4a-seq-project',NOW(),NOW()) RETURNING id", params: [] },
          { tbl: 'project_links', sql: "INSERT INTO project_links(project_id,kind,resource_id,created_at) SELECT MAX(id),'note','1',NOW() FROM projects RETURNING id", params: [] },
          { tbl: 'task_progress_notes', sql: "INSERT INTO task_progress_notes(task_id,actor_kind,actor_id,actor_name,body,task_version,request_id,created_at) SELECT MAX(id),'owner','owner','owner','seq',2,'seq',NOW() FROM tasks RETURNING id", params: [] },
          { tbl: 'agent_proposals', sql: "INSERT INTO agent_proposals(actor_kind,actor_id,actor_name,action_type,risk_level,summary,created_at,updated_at) VALUES ('owner','owner','owner','advisory','low','seq',NOW(),NOW()) RETURNING id", params: [] },
          { tbl: 'domain_events', sql: "INSERT INTO domain_events(publish_seq,type,source,source_key,resource_kind,resource_id,occurred_at,recorded_at,severity,summary,payload_json) VALUES (1,'task.overdue','task','r4a:seq','task','1',NOW(),NOW(),'warning','seq','{}'::jsonb) RETURNING id", params: [] },
          { tbl: 'event_task_links', sql: "INSERT INTO event_task_links(event_id,task_id,dedup_key,created_by_actor,created_at) SELECT (SELECT MAX(id) FROM domain_events),(SELECT MAX(id) FROM tasks),'r4a:seq:link','owner',NOW() RETURNING id", params: [] },
          { tbl: 'event_subscriptions', sql: "INSERT INTO event_subscriptions(owner_type,name,created_at,updated_at) VALUES ('owner','r4a-seq',NOW(),NOW()) RETURNING id", params: [] },
          { tbl: 'backup_runs', sql: "INSERT INTO backup_runs(run_key,trigger,status,started_at) VALUES ('r4a-seq-run','manual','succeeded',NOW()) RETURNING id", params: [] },
          { tbl: 'host_alert_rules', sql: "INSERT INTO host_alert_rules(host_id,metric,threshold,recover_threshold,created_at,updated_at) VALUES ('*','cpu_pct',90,80,NOW(),NOW()) RETURNING id", params: [] },
          { tbl: 'host_alert_episodes', sql: "INSERT INTO host_alert_episodes(rule_id,host_id,status,opened_at,updated_at) SELECT MAX(id),'node-a','open',NOW(),NOW() FROM host_alert_rules RETURNING id", params: [] },
          { tbl: 'event_webhook_subscriptions', sql: "INSERT INTO event_webhook_subscriptions(name,url,secret_enc,secret_fingerprint,created_at,updated_at) VALUES ('r4a-seq','https://example.com/hook','enc:v1:seq','fp-seq',NOW(),NOW()) RETURNING id", params: [] },
          { tbl: 'resource_relations', sql: "INSERT INTO resource_relations(from_kind,from_id,to_kind,to_id,relation_type,created_at) VALUES ('note','1','task','2','related',NOW()) RETURNING id", params: [] },
          { tbl: 'event_webhook_deliveries', sql: "INSERT INTO event_webhook_deliveries(subscription_id,event_id,delivery_key,status,next_attempt_at,created_at,updated_at) SELECT (SELECT MAX(id) FROM event_webhook_subscriptions),(SELECT MAX(id) FROM domain_events),'r4a:seq:del','pending',NOW(),NOW(),NOW() RETURNING id", params: [] },
          { tbl: 'inbox_items', sql: "INSERT INTO inbox_items(title,content,source_type,content_fingerprint,space_key,created_by_kind,captured_at,updated_at) VALUES ('title','body','text','test','owner','owner',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP) RETURNING id", params: [] },
          { tbl: 'inbox_attachments', sql: "INSERT INTO inbox_attachments(item_id,attachment_id,role,state,name,mime,kind,bytes,extract_status,created_at) SELECT (SELECT MAX(id) FROM inbox_items),(SELECT MAX(id) FROM attachments),'document','staging','seq.txt','text/plain','file',1,'none',NOW() RETURNING id", params: [] },
          { tbl: 'inbox_enrichments', sql: "INSERT INTO inbox_enrichments(item_id,input_version,content_hash,mode,provider_fingerprint,status,created_at,updated_at) SELECT MAX(id),1,'seq-hash','rules','local-rules-v1','succeeded',NOW(),NOW() FROM inbox_items RETURNING id", params: [] },
          { tbl: 'inbox_upload_intents', sql: "INSERT INTO inbox_upload_intents(item_id,client_intent_key,file_name,expected_bytes,mime,state,created_at,updated_at,finished_at) SELECT MAX(id),'r4a-seq-intent','seq.txt',1,'text/plain','pending',NOW(),NOW(),NULL FROM inbox_items RETURNING id", params: [] },
          { tbl: 'automation_rules', sql: "INSERT INTO automation_rules(name,enabled,version,spec,start_seq,cursor_seq,created_by,updated_at) VALUES ('r4a-seq',0,1,'{}',0,0,'owner','2026-01-01T00:00:00.000Z') RETURNING id", params: [] },
          { tbl: 'automation_runs', sql: "INSERT INTO automation_runs(rule_id,event_id,rule_version,snapshot,matched,status,started_at) SELECT MAX(id),1,1,'{}',0,'skipped','2026-01-01T00:00:00.000Z' FROM automation_rules RETURNING id", params: [] },
          { tbl: 'saved_views', sql: "INSERT INTO saved_views(name,resource_kind,filter_schema_version,filter_json,sort_key,created_at,updated_at) VALUES ('r4a-seq-view','task',1,'{}'::jsonb,'updated_desc',NOW(),NOW()) RETURNING id", params: [] },
          { tbl: 'dashboard_widgets', sql: "INSERT INTO dashboard_widgets(view_id,presentation,item_limit,created_at,updated_at) SELECT MAX(id),'list',5,NOW(),NOW() FROM saved_views RETURNING id", params: [] },
          { tbl: 'agent_audit', sql: "INSERT INTO agent_audit(agent_id,action,occurred_at,status,request_id) SELECT MAX(id),'search',1,200,'test' FROM agent_tokens RETURNING id", params: [] },
          { tbl: 'notification_channels', sql: "INSERT INTO notification_channels(kind,enabled,events,target,gap,retries,timeout) VALUES ('webhook',0,',down,','sealed',30,3,10) RETURNING id", params: [] },
          { tbl: 'notification_deliveries', sql: "INSERT INTO notification_deliveries(channel_id,event,dedup) SELECT MAX(id),'test','seq' FROM notification_channels RETURNING id", params: [] },
          { tbl: 'mail_accounts', sql: "INSERT INTO mail_accounts (host, username, created_at, updated_at) VALUES ('imap.seq.test', 'seq', NOW(), NOW()) RETURNING id", params: [] },
          { tbl: 'service_deployments', sql: "INSERT INTO service_deployments (server_id, service_id, path) VALUES ('node-b', 'batch-job', '/opt/seq-test') RETURNING id", params: [] },
          { tbl: 'service_revisions', sql: "INSERT INTO service_revisions (version, snapshot, sha256, source) VALUES (999, '{}'::jsonb, '0000', 'api') RETURNING id", params: [] },
        ]
        assert.equal(seqChecks.length, PG_IDENTITY_TABLES.length)
        for (const check of seqChecks) {
          const maxRes = await pool.query<{ m: string | null }>(`SELECT MAX(id) AS m FROM ${check.tbl}`)
          const oldMax = maxRes.rows[0]?.m ? Number(maxRes.rows[0].m) : 0
          const ins = await pool.query<{ id: string | number }>(check.sql, check.params)
          const newId = Number(ins.rows[0]!.id)
          assert.ok(newId > oldMax, `${check.tbl} 序列未校准：newId=${newId}, oldMax=${oldMax}`)
        }
      })

      // ==================================================================
      // Part B: 实时基准时钟迁库 -> 全栈 PG17 App -> R0 黑盒契约 -> 备份与源摘要
      // ==================================================================
      let backupFilePath = ''
      let sourcePgDigest: Awaited<ReturnType<typeof extractPgDigest>> | undefined
      const sourceExtraCounts: Record<string, number> = {}

      await withTestPgSchema(baseConfig, async (pool) => {
        await migrateSqliteToPg({
          sqlitePath: liveFixture.dbPath,
          dataDir: liveFixture.dir,
          pool,
          secretKey: liveFixture.secretKey,
        })

        const uow = new PgUnitOfWork(pool)
        const pgContainer = await createPgAppContainer({
          pool,
          uow,
          dataDir: liveFixture.dir,
          secretKey: liveFixture.secretKey,
          testMode: true,
          runMigrations: false,
          ownsPool: false,
        })
        const app = createPgHonoApp(pgContainer)

        const req = (path: string, init: RequestInit = {}, authed = true) => {
          const headers = new Headers(init.headers)
          if (authed) headers.set('Authorization', `Bearer ${GOLDEN_API_TOKEN}`)
          if (init.body && !headers.has('Content-Type')) {
            headers.set('Content-Type', 'application/json')
          }
          return Promise.resolve(app.request(path, { ...init, headers }))
        }

        // 就绪探针
        const readyRes = await req('/api/ready', {}, false)
        assert.equal(readyRes.status, 200)
        const readyBody = (await readyRes.json()) as { ready: boolean; appliedMigrations: number }
        assert.equal(readyBody.ready, true)
        assert.equal(readyBody.appliedMigrations, 18)

        // 跑通 R0 黄金黑盒 API 契约套件
        await runBaselineApiContractSuite(req, {
          expectedOverdueDue: liveFixture.dueDates.overdue,
          expectedBackupMember: 'pg-snapshot.json',
        })

        // 采集源 PG 完整摘要（含关系化表行数）
        sourcePgDigest = await extractPgDigest(pool, liveFixture.dir, liveFixture.secretKey)
        for (const tbl of ['service_servers', 'services', 'service_deployments', 'service_revisions', 'host_configs']) {
          const r = await pool.query<{ n: string }>(`SELECT COUNT(*) AS n FROM ${tbl}`)
          sourceExtraCounts[tbl] = Number(r.rows[0]!.n)
        }

        // 执行 PG17 事务性一致逻辑快照备份
        const bak = await collectPgBackup({
          pool,
          dataDir: liveFixture.dir,
          date: new Date(),
          instanceId: 'pinfolio-r4a-test',
          outputDir: backupOutDir,
        })
        backupFilePath = bak.file
        assert.ok(bak.size > 0)
        assert.ok(bak.manifest.members.some((m) => m.name === 'pg-snapshot.json'))
        assert.ok(bak.manifest.members.some((m) => m.name === 'data/services.json'))
        assert.ok(bak.manifest.members.some((m) => m.name === 'data/metrics.json'))

        // 优雅关闭 -> /api/ready 应变为 503 draining
        await pgContainer.close()
        assert.equal(pgContainer.isDraining(), true)
        const drainingRes = await req('/api/ready', {}, false)
        assert.equal(drainingRes.status, 503)

        // 验证连接池零泄漏
        const stats = pool.stats()
        assert.equal(stats.totalCount, stats.idleCount)
        assert.equal(stats.waitingCount, 0)
      })

      // ==================================================================
      // Part C: 独立空 Schema 恢复 + 全量 21 表摘要零差异 + 关系化表一致
      // ==================================================================
      await withTestPgSchema(baseConfig, async (restorePool) => {
        const rst = await restorePgBackup({
          file: backupFilePath,
          pool: restorePool,
          targetDir: restoreFilesDir,
        })
        assert.equal(
          rst.ok,
          true,
          `独立恢复失败：errors=${JSON.stringify(rst.errors)}`,
        )
        assert.equal(rst.sequencesCalibrated.length, PG_IDENTITY_TABLES.length)
        assert.ok(rst.restoredFiles.includes('data/services.json'))
        assert.ok(rst.restoredFiles.includes('data/metrics.json'))

        const restoredDigest = await extractPgDigest(
          restorePool,
          liveFixture.dir,
          liveFixture.secretKey,
        )
        const restoreCmp = compareMigrationDigests(sourcePgDigest!, restoredDigest)
        assert.equal(
          restoreCmp.ok,
          true,
          `备份恢复后 21 表摘要必须 100% 零差异: ${JSON.stringify(restoreCmp.mismatches, null, 2)}`,
        )

        for (const [tbl, expected] of Object.entries(sourceExtraCounts)) {
          const r = await restorePool.query<{ n: string }>(`SELECT COUNT(*) AS n FROM ${tbl}`)
          assert.equal(Number(r.rows[0]!.n), expected, `恢复后表 ${tbl} 行数不一致`)
        }
      })

      // ==================================================================
      // Part D (P1-3 回归): 缺失清单成员时 restorePgBackup 必须拒绝恢复
      // ==================================================================
      const tamperedBackup = join(backupOutDir, 'tampered-missing-member.tar.gz')
      const origEntries = readTar(gunzipSync(readFileSync(backupFilePath)))
      const droppedEntries = origEntries.filter((e) => e.name !== 'data/services.json')
      assert.ok(droppedEntries.length < origEntries.length, '测试样本必须包含 data/services.json')
      writeFileSync(tamperedBackup, gzipSync(createTar(droppedEntries)))

      await withTestPgSchema(baseConfig, async (tamperPool) => {
        const badRst = await restorePgBackup({
          file: tamperedBackup,
          pool: tamperPool,
        })
        assert.equal(badRst.ok, false, '缺失清单成员必须返回 ok=false')
        assert.ok(
          badRst.errors.some((e) => e.includes('data/services.json')),
          `错误消息必须明确指出缺失成员，实际: ${JSON.stringify(badRst.errors)}`,
        )
      })
    })
  } finally {
    detFixture.close()
    liveFixture.close()
    rmSync(deterministicDir, { recursive: true, force: true })
    rmSync(liveDir, { recursive: true, force: true })
    rmSync(backupOutDir, { recursive: true, force: true })
    rmSync(restoreFilesDir, { recursive: true, force: true })
  }
})

test('P1-1 回归：孤儿 mail_messages、悬空可空 FK 与 services.json 脏引用安全迁移并输出诊断', realPg, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pinfolio-r4a-orphans-'))
  const fixture = createGoldenSqliteV11Fixture(dir, { now: new Date(GOLDEN_NOW_ISO) })
  try {
    // 临时关闭 SQLite 外键校验注入真实历史脏数据
    fixture.db.exec('PRAGMA foreign_keys = OFF;')
    fixture.db.prepare(
      `INSERT INTO mail_messages (account_id, folder, uid, subject, synced_at)
       VALUES (99999, 'INBOX', 1, 'orphan-msg', ?)`,
    ).run(GOLDEN_NOW_ISO)
    fixture.db.prepare(
      `INSERT INTO notes (id, content, asset_id, created_at, updated_at)
       VALUES (99, 'dangling-asset-note', 88888, ?, ?)`,
    ).run(GOLDEN_NOW_ISO, GOLDEN_NOW_ISO)
    fixture.db.prepare(
      `INSERT INTO asset_renewals (id, asset_id, asset_name, old_due, new_due, paid_at, note_id, request_id, created_at)
       VALUES (99, 77777, 'ghost', '2026-01-01', '2027-01-01', '2026-01-01', 66666, 'req-orphan-fk', ?)`,
    ).run(GOLDEN_NOW_ISO)
    fixture.db.exec('PRAGMA foreign_keys = ON;')

    // 给 services.json 注入悬空 assetId / monitorId
    const svcRaw = JSON.parse(readFileSync(fixture.servicesFile, 'utf8'))
    if (Array.isArray(svcRaw.services) && svcRaw.services[0]) {
      svcRaw.services[0].assetId = 55555
      svcRaw.services[0].monitorId = 44444
    }
    writeFileSync(fixture.servicesFile, JSON.stringify(svcRaw, null, 2), 'utf8')

    await runWithRealPg(async (baseConfig) => {
      await withTestPgSchema(baseConfig, async (pool) => {
        const res = await migrateSqliteToPg({
          sqlitePath: fixture.dbPath,
          dataDir: fixture.dir,
          pool,
          secretKey: fixture.secretKey,
          batchSize: 2, // 同时实测游标分页多批次写入
        })
        assert.equal(res.orphans.mail_messages, 1)
        assert.equal(res.orphans.notes_asset_id_nullified, 1)
        assert.equal(res.orphans.asset_renewals_asset_id_nullified, 1)
        assert.equal(res.orphans.asset_renewals_note_id_nullified, 1)
        assert.equal(res.orphans.services_fk_nullified, 2)

        const noteCheck = await pool.query<{ asset_id: string | null }>('SELECT asset_id FROM notes WHERE id = 99')
        assert.equal(noteCheck.rows[0]?.asset_id, null)
        const renCheck = await pool.query<{ asset_id: string | null; note_id: string | null }>(
          'SELECT asset_id, note_id FROM asset_renewals WHERE id = 99',
        )
        assert.equal(renCheck.rows[0]?.asset_id, null)
        assert.equal(renCheck.rows[0]?.note_id, null)

        // 清洗口径对账：含历史脏外键的源库启用 sanitized:true 后 21 表零差异通过
        const sanitizedDigest = extractSqliteV11Digest(fixture.db, fixture.dir, fixture.secretKey, {
          sanitized: true,
        })
        const pgDigest = await extractPgDigest(pool, fixture.dir, fixture.secretKey)
        const cmp = compareMigrationDigests(sanitizedDigest, pgDigest)
        assert.equal(cmp.ok, true, `sanitized 口径对账差异: ${JSON.stringify(cmp.mismatches, null, 2)}`)
      })
    })
  } finally {
    fixture.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P1-2 硬守卫：pg-app.ts 静态传递导入闭包零 SQLite + 干净子进程不生成 pinboard.db', () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
  const serverDir = join(root, 'server')
  const entry = join(serverDir, 'bootstrap', 'pg-app.ts')
  const IMPORT_RE =
    /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[^'";]+?\s+from\s+)?['"]([^'"]+)['"]/g

  const visited = new Set<string>()
  const violations: string[] = []
  const queue = [entry]

  while (queue.length > 0) {
    const file = queue.pop()!
    if (visited.has(file)) continue
    visited.add(file)
    const src = readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/.*$/gm, '$1')
    const rel = relative(root, file).replace(/\\/g, '/')

    for (const m of src.matchAll(IMPORT_RE)) {
      const spec = m[1]
      if (!spec) continue
      if (spec === 'node:sqlite' || spec === 'sqlite') {
        violations.push(`${rel} -> ${spec}`)
        continue
      }
      if (!spec.startsWith('.')) continue
      const baseTarget = resolve(dirname(file), spec.replace(/\.js$/, '.ts'))
      const candidate = existsSync(baseTarget)
        ? baseTarget
        : existsSync(baseTarget.replace(/\.ts$/, '/index.ts'))
          ? baseTarget.replace(/\.ts$/, '/index.ts')
          : null
      if (!candidate) continue
      const targetRel = relative(serverDir, candidate).replace(/\\/g, '/')
      if (targetRel === 'db.ts') {
        violations.push(`${rel} -> server/db.ts`)
        continue
      }
      if (candidate.startsWith(serverDir) && !visited.has(candidate)) {
        queue.push(candidate)
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `pg-app.ts 静态传递导入闭包仍依赖 SQLite：\n${violations.join('\n')}`,
  )
  assert.ok(visited.size > 10, `闭包扫描文件数异常过小: ${visited.size}`)

  // 真实干净子进程验证：动态 import pg-app.ts 绝不在 PINBOARD_DATA 下生成 pinboard.db
  const freshDataDir = mkdtempSync(join(tmpdir(), 'pinfolio-r4a-subproc-'))
  try {
    execFileSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '-e',
        "import('./server/bootstrap/pg-app.ts').then(() => process.exit(0))",
      ],
      {
        cwd: root,
        env: { ...process.env, PINBOARD_DATA: freshDataDir },
        stdio: 'pipe',
      },
    )
    assert.equal(existsSync(join(freshDataDir, 'pinboard.db')), false, '干净子进程导入 pg-app.ts 不应创建 pinboard.db')
    assert.equal(existsSync(join(freshDataDir, 'pinboard.db-wal')), false)
  } finally {
    rmSync(freshDataDir, { recursive: true, force: true })
  }
})

test('P1-2 回归：纯 PG17 全栈 App 绝不创建 pinboard.db 且 /api/tunnel 读写 PG settings', realPg, async () => {
  const freshDataDir = mkdtempSync(join(tmpdir(), 'pinfolio-r4a-nosqlite-'))
  try {
    await runWithRealPg(async (baseConfig) => {
      await withTestPgSchema(baseConfig, async (pool) => {
        const pgContainer = await createPgAppContainer({
          pool,
          dataDir: freshDataDir,
          testMode: true,
          ownsPool: false,
        })
        const app = createPgHonoApp(pgContainer)

        // 全程未创建 pinboard.db
        assert.equal(existsSync(join(freshDataDir, 'pinboard.db')), false)

        // 签发一个会话 token 用于测试鉴权后的 /api/tunnel
        const setupRes = await app.request('/api/auth/setup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: 'pg-only-strong-password' }),
        })
        assert.equal(setupRes.status, 200)
        const cookie = setupRes.headers.get('set-cookie')?.split(';')[0] ?? ''

        const getRes = await app.request('/api/tunnel', { headers: { Cookie: cookie } })
        assert.equal(getRes.status, 200)
        const getBody = (await getRes.json()) as { publicUrl: string; instanceId: string }
        assert.equal(getBody.publicUrl, '')
        assert.ok(getBody.instanceId.length > 0)

        // 验证实例 ID 来自 PG settings
        const pgIdRow = await pool.query<{ value: string }>(
          "SELECT value FROM settings WHERE key = 'tunnel.instance_id'",
        )
        assert.equal(pgIdRow.rows[0]?.value, getBody.instanceId)

        // 再次确认数据目录没有生成任何 SQLite 文件
        assert.equal(existsSync(join(freshDataDir, 'pinboard.db')), false)

        await pgContainer.close()
      })
    })
  } finally {
    rmSync(freshDataDir, { recursive: true, force: true })
  }
})
