import { realPg } from './pg-availability.mts'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPgHonoApp } from '../../server/bootstrap/pg-app.js'
import { createPgAppContainer } from '../../server/bootstrap/pg-container.js'
import { migratePg } from '../../server/db/pg/index.js'
import { probeTestPg, withTempPgCluster, withTestPgSchema } from '../helpers/pg-test-harness.mts'
import { runIssue635Contract } from './issue635-contract.mts'

test('PG #635 contract: scoped tag counts, safe note titles, archived result notes, guarded delete, workflow completion', realPg, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'issue635-pg-'))
  try {
    const run = async (baseConfig: any) => {
      await withTestPgSchema(baseConfig, async (pool: any) => {
        await migratePg(pool)
        const container = await createPgAppContainer({ pool, dataDir, testMode: true, runMigrations: false, ownsPool: false })
        const app = createPgHonoApp(container)
        await runIssue635Contract(app, async (sql) => (await pool.query(sql)).rows as any[])
      })
    }
    if (process.env.TEST_DATABASE_URL?.trim()) {
      const probe = await probeTestPg()
      if (!probe.available || !probe.baseConfig) throw new Error(probe.reason ?? 'TEST_DATABASE_URL unavailable')
      await run(probe.baseConfig)
    } else {
      await withTempPgCluster(run)
    }
  } finally {
    try { rmSync(dataDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})
