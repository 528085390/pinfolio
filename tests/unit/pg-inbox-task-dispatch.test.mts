import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInboxTaskDispatchContract } from './inbox-task-dispatch-contract.mts'
import { localPgOnly } from './pg-availability.mts'

test('PG17 inbox-to-task atomic dispatch contract (Issue #53)', localPgOnly, async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'inbox-dispatch-pg-'))
  process.env.PINBOARD_DATA = dataDir
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const { createPgAppContainer } = await import('../../server/bootstrap/pg-container.js')
  const { createPgHonoApp } = await import('../../server/bootstrap/pg-app.js')
  const { withTempPgCluster, withTestPgSchema } = await import('../helpers/pg-test-harness.mts')
  await withTempPgCluster(config => withTestPgSchema(config, async pool => {
    const container = await createPgAppContainer({ pool, dataDir, testMode: true, ownsPool: false })
    try {
      await runInboxTaskDispatchContract(createPgHonoApp(container), async q => (await pool.query(q)).rows, true)
    } finally {
      await container.close()
    }
  }))
})
