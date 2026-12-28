import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { contract } from './tasks-contract.mts'
import { localPgOnly } from './pg-availability.mts'

test('PG17 task contract and independent schema restore', localPgOnly, async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tasks-pg-'))
  process.env.PINBOARD_DATA = dataDir
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const { createPgAppContainer } = await import('../../server/bootstrap/pg-container.js')
  const { createPgHonoApp } = await import('../../server/bootstrap/pg-app.js')
  const { withTempPgCluster, withTestPgSchema } = await import('../helpers/pg-test-harness.mts')
  const { collectPgBackup } = await import('../../server/contexts/backup/infrastructure/pg-backup-collect.js')
  const { restorePgBackup } = await import('../../server/contexts/backup/infrastructure/pg-backup-restore.js')
  const { PG_IDENTITY_TABLES } = await import('../../server/db/pg/verify-migration.js')
  await withTempPgCluster(config => withTestPgSchema(config, async pool => {
    const opts = { dataDir, testMode: true, ownsPool: false }
    const container = await createPgAppContainer({ pool, ...opts })
    try {
      const { legacy, a, captured, key } = await contract(createPgHonoApp(container), async q => (await pool.query(q)).rows, true)
      const archive = await collectPgBackup({ pool, dataDir, outputDir: dataDir, date: new Date(), instanceId: 'test' })
      await withTestPgSchema(config, async dest => {
        const report = await restorePgBackup({ pool: dest, file: archive.file })
        assert.ok(report.ok)
        assert.equal(report.sequencesCalibrated.length, PG_IDENTITY_TABLES.length)
        for (const table of ['tasks','task_dependencies','task_activities','inbox_items', 'agent_tokens', 'agent_audit']) {
          const query = 'SELECT * FROM ' + table + ' ORDER BY 1,2'
          assert.deepEqual((await dest.query(query)).rows, (await pool.query(query)).rows)
        }
        const copy = await createPgAppContainer({ pool: dest, ...opts })
        try {
          const app = createPgHonoApp(copy)
          const get = (path: string, token: string) => app.request('/api/agent/' + path,
            { headers: { Authorization: 'Bearer ' + token, 'Idempotency-Key': key } })
          assert.equal((await get('tasks', legacy.token)).status, 403)
          assert.deepEqual(await (await get('operation', a.token)).json(),
            { state: 'committed', action: 'task_create', ...captured })
        } finally { await copy.close() }
      })
    } finally { await container.close() }
  }))
})
