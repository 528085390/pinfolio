import { realPg } from './pg-availability.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createPgHonoApp } from '../../server/bootstrap/pg-app.js'
import { createPgAppContainer } from '../../server/bootstrap/pg-container.js'
import { collectPgBackup } from '../../server/contexts/backup/infrastructure/pg-backup-collect.js'
import { restorePgBackup } from '../../server/contexts/backup/infrastructure/pg-backup-restore.js'
import { migratePg, type PgConfig } from '../../server/db/pg/index.js'
import { migrateSqliteToPg } from '../../server/db/pg/migrate-from-sqlite.js'
import { migrate } from '../../server/migrations.js'
import { probeTestPg, withTempPgCluster, withTestPgSchema } from '../helpers/pg-test-harness.mts'
import { runNoteScopeContract } from './note-scope-contract.mts'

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

test('PG17 0017_note_scope contract, SQLite->PG17 migration, and backup/restore roundtrip', realPg, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'note-scope-pg-'))
  const backupDir = mkdtempSync(join(tmpdir(), 'note-scope-pg-bak-'))
  const sqliteDir = mkdtempSync(join(tmpdir(), 'note-scope-sqlite-src-'))

  try {
    await runWithRealPg(async (baseConfig) => {
      // 1. Live PG17 HTTP contract
      await withTestPgSchema(baseConfig, async (pool) => {
        const applied = await migratePg(pool)
        assert.ok(applied.applied.includes('0017_note_scope'))
        const skipped = await migratePg(pool)
        assert.ok(skipped.skipped.includes('0017_note_scope'))

        const container = await createPgAppContainer({
          pool,
          dataDir,
          testMode: true,
          runMigrations: false,
          ownsPool: false,
        })
        const app = createPgHonoApp(container)
        try {
          await runNoteScopeContract(app, async (sql) => (await pool.query(sql)).rows as any[], { pg: true })

          // 2. Logical backup & restore into fresh schema preserves scope
          const bak = await collectPgBackup({
            pool,
            dataDir,
            outputDir: backupDir,
            date: new Date('2026-12-30T00:00:00.000Z'),
            instanceId: 'note-scope-test',
          })
          await withTestPgSchema(baseConfig, async (restoredPool) => {
            const report = await restorePgBackup({ file: bak.file, pool: restoredPool })
            assert.equal(report.ok, true, JSON.stringify(report.errors))
            const res = await restoredPool.query<{ scope: string; n: string }>(
              'SELECT scope, COUNT(*)::text AS n FROM notes GROUP BY scope ORDER BY scope',
            )
            const map = new Map(res.rows.map((r) => [r.scope, Number(r.n)]))
            assert.equal(map.get('project_only'), 3)
            assert.ok((map.get('normal') ?? 0) >= 507)
          })
        } finally {
          await container.close()
        }
      })

      // 3. Offline SQLite v27 -> PG17 migration preserves notes.scope
      const dbPath = join(sqliteDir, 'pinboard.db')
      const sdb = new DatabaseSync(dbPath)
      try {
        assert.equal(migrate(sdb), 27)
        sdb.prepare(
          "INSERT INTO notes(id,content,pinned,archived,done,scope,created_at,updated_at) VALUES (1,'normal doc',0,0,0,'normal','2026-12-30T00:00:00.000Z','2026-12-30T00:00:00.000Z')",
        ).run()
        sdb.prepare(
          "INSERT INTO notes(id,content,pinned,archived,done,scope,created_at,updated_at) VALUES (2,'project doc',0,0,0,'project_only','2026-12-30T00:00:00.000Z','2026-12-30T00:00:00.000Z')",
        ).run()
      } finally {
        sdb.close()
      }
      await withTestPgSchema(baseConfig, async (targetPool) => {
        const mig = await migrateSqliteToPg({
          sqlitePath: dbPath,
          dataDir: sqliteDir,
          pool: targetPool,
        })
        assert.equal(mig.userVersion, 27)
        const rows = await targetPool.query<{ id: string; scope: string }>(
          'SELECT id::text, scope FROM notes ORDER BY id ASC',
        )
        assert.deepEqual(rows.rows, [
          { id: '1', scope: 'normal' },
          { id: '2', scope: 'project_only' },
        ])
      })
    })
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(backupDir, { recursive: true, force: true })
    rmSync(sqliteDir, { recursive: true, force: true })
  }
})
