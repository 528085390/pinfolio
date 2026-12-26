import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createPgHonoApp } from '../../server/app.js'
import { createPgAppContainer } from '../../server/bootstrap/pg-container.js'
import { collectPgBackup } from '../../server/contexts/backup/infrastructure/pg-backup-collect.js'
import { restorePgBackup } from '../../server/contexts/backup/infrastructure/pg-backup-restore.js'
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

test('PG17 R4-A 端到端黄金迁库、零差异对账、全栈契约与备份恢复闭环', async () => {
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
      // Part A: 固定 GOLDEN_NOW_ISO 确定性迁库与 100% 零差异对账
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

        // 序列校准验证：插入新行不得触发 23505，且 id > max_old_id
        for (const [tbl, sql, params] of [
          ['tags', 'INSERT INTO tags (name, color) VALUES ($1, $2) RETURNING id', ['r4a-seq-tag', '#123456']],
          ['notes', 'INSERT INTO notes (content, created_at, updated_at) VALUES ($1, NOW(), NOW()) RETURNING id', ['r4a-seq-note']],
          ['assets', 'INSERT INTO assets (name, created_at, updated_at) VALUES ($1, NOW(), NOW()) RETURNING id', ['r4a-seq-asset']],
          ['monitors', 'INSERT INTO monitors (name, type, created_at, updated_at) VALUES ($1, $2, NOW(), NOW()) RETURNING id', ['r4a-seq-mon', 'http']],
        ] as const) {
          const oldMax = sqliteDigest.tables[tbl]!.maxId ?? 0
          const ins = await pool.query<{ id: string | number }>(sql, params)
          const newId = Number(ins.rows[0]!.id)
          assert.ok(newId > oldMax, `${tbl} 序列未校准：newId=${newId}, oldMax=${oldMax}`)
        }
      })

      // ==================================================================
      // Part B: 实时基准时钟迁库 -> 全栈 PG17 App -> R0 黑盒契约 -> 备份恢复
      // ==================================================================
      let backupFilePath = ''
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
        assert.ok(readyBody.appliedMigrations >= 1)

        // 跑通 R0 黄金黑盒 API 契约套件
        await runBaselineApiContractSuite(req, {
          expectedOverdueDue: liveFixture.dueDates.overdue,
          expectedBackupMember: 'pg-snapshot.json',
        })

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

      // Part C: 在全新的空 PG Schema 执行独立恢复验证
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

        // 核验关键业务表恢复完整（含 R0 契约中新增的续费记录与删除后的便签数）
        const assetsCount = await restorePool.query<{ n: string }>('SELECT COUNT(*) AS n FROM assets')
        assert.equal(Number(assetsCount.rows[0]!.n), 4)
        const servicesCount = await restorePool.query<{ n: string }>('SELECT COUNT(*) AS n FROM services')
        assert.ok(Number(servicesCount.rows[0]!.n) >= 1)
        const hostsCount = await restorePool.query<{ n: string }>('SELECT COUNT(*) AS n FROM host_configs')
        assert.ok(Number(hostsCount.rows[0]!.n) >= 1)
        const renewalCount = await restorePool.query<{ n: string }>(
          "SELECT COUNT(*) AS n FROM asset_renewals WHERE request_id = 'req-contract-replay-01'",
        )
        assert.equal(Number(renewalCount.rows[0]!.n), 1)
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
