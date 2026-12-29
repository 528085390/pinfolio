import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runQueueContract } from './queue-contract.mts'
import { localPgOnly } from './pg-availability.mts'

test('PG17 queue contract, 0015 migration, and independent schema backup/restore', localPgOnly, async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'queue-pg-'))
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
      await runQueueContract({
        app: createPgHonoApp(container),
        sql: async q => (await pool.query(q)).rows,
        expireDue: () => container.identity.queue.expireDue(),
        pg: true,
      })

      const archive = await collectPgBackup({ pool, dataDir, outputDir: dataDir, date: new Date(), instanceId: 'queue-test' })
      await withTestPgSchema(config, async dest => {
        const report = await restorePgBackup({ pool: dest, file: archive.file })
        assert.ok(report.ok)
        assert.equal(report.sequencesCalibrated.length, PG_IDENTITY_TABLES.length)
        for (const table of ['queue_attempts', 'queue_receipts']) {
          const query = 'SELECT * FROM ' + table + ' ORDER BY 1,2'
          assert.deepEqual((await dest.query(query)).rows, (await pool.query(query)).rows)
        }
      })
    } finally {
      await container.close()
    }
  }))
})
