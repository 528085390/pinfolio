import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executionContract } from './tasks-execution-contract.mts'
import { localPgOnly } from './pg-availability.mts'

test('PG17 tasks execution classification and filtering contract (Issue #54)', localPgOnly, async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tasks-exec-pg-'))
  process.env.PINBOARD_DATA = dataDir
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const { createPgAppContainer } = await import('../../server/bootstrap/pg-container.js')
  const { createPgHonoApp } = await import('../../server/bootstrap/pg-app.js')
  const { withTempPgCluster, withTestPgSchema } = await import('../helpers/pg-test-harness.mts')
  await withTempPgCluster(config => withTestPgSchema(config, async pool => {
    const container = await createPgAppContainer({ pool, dataDir, testMode: true, ownsPool: false })
    try {
      await executionContract(createPgHonoApp(container), async q => (await pool.query(q)).rows)
    } finally {
      await container.close()
    }
  }))
})
