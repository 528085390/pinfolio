import { realPg } from './pg-availability.mts'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPgHonoApp } from '../../server/bootstrap/pg-app.js'
import { createPgAppContainer } from '../../server/bootstrap/pg-container.js'
import { migratePg, type PgConfig } from '../../server/db/pg/index.js'
import { probeTestPg, withTempPgCluster, withTestPgSchema } from '../helpers/pg-test-harness.mts'
import { runAgentGrantMetaContract } from './agent-grant-meta-contract.mts'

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

test('PG17 Issue #41 agent grant notes project filter, includeMeta, and ACL contract', realPg, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-grant-meta-pg-'))
  try {
    await runWithRealPg(async (baseConfig) => {
      await withTestPgSchema(baseConfig, async (pool) => {
        await migratePg(pool)
        const container = await createPgAppContainer({
          pool,
          dataDir,
          testMode: true,
          runMigrations: false,
          ownsPool: false,
        })
        const app = createPgHonoApp(container)
        try {
          await runAgentGrantMetaContract(app, async (sql) => (await pool.query(sql)).rows as any[])
        } finally {
          await container.close()
        }
      })
    })
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})
