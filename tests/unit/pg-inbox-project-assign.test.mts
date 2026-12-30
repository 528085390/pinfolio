import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInboxProjectAssignContract } from './inbox-project-assign-contract.mts'
import { localPgOnly } from './pg-availability.mts'

test('PG17 inbox direct project assignment contract (Issue #47)', localPgOnly, async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'inbox-proj-pg-'))
  process.env.PINBOARD_DATA = dataDir
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const { createPgAppContainer } = await import('../../server/bootstrap/pg-container.js')
  const { createPgHonoApp } = await import('../../server/bootstrap/pg-app.js')
  const { withTempPgCluster, withTestPgSchema } = await import('../helpers/pg-test-harness.mts')
  await withTempPgCluster(config => withTestPgSchema(config, async pool => {
    const container = await createPgAppContainer({ pool, dataDir, testMode: true, ownsPool: false })
    try {
      await runInboxProjectAssignContract(createPgHonoApp(container), async q => (await pool.query(q)).rows, true)
    } finally {
      await container.close()
    }
  }))
})
