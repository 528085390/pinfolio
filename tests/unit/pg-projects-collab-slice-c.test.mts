import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sliceCContract } from './projects-collab-contract.mts'
import { localPgOnly } from './pg-availability.mts'

test('PG17 projects/collab contract and independent schema restore', localPgOnly, async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'proj-pg-c-'))
  process.env.PINBOARD_DATA = dataDir
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const { createPgAppContainer } = await import('../../server/bootstrap/pg-container.js')
  const { createPgHonoApp } = await import('../../server/bootstrap/pg-app.js')
  const { withTempPgCluster, withTestPgSchema } = await import('../helpers/pg-test-harness.mts')
  const { collectPgBackup } = await import('../../server/contexts/backup/infrastructure/pg-backup-collect.js')
  const { restorePgBackup } = await import('../../server/contexts/backup/infrastructure/pg-backup-restore.js')

  await withTempPgCluster(config => withTestPgSchema(config, async pool => {
    const opts = { dataDir, testMode: true, ownsPool: false }
    const container = await createPgAppContainer({ pool, ...opts })
    try {
      const { legacy, p1 } = await sliceCContract(createPgHonoApp(container), async q => (await pool.query(q)).rows, { pg: true })
      const archive = await collectPgBackup({ pool, dataDir, outputDir: dataDir, date: new Date(), instanceId: 'test-c' })
      await withTestPgSchema(config, async dest => {
        const report = await restorePgBackup({ pool: dest, file: archive.file })
        assert.ok(report.ok, JSON.stringify(report.errors))
        assert.equal(report.sequencesCalibrated.length, 23)
        for (const table of ['projects', 'project_links', 'task_progress_notes', 'agent_proposals', 'agent_tokens', 'agent_audit']) {
          const query = 'SELECT * FROM ' + table + ' ORDER BY 1,2'
          assert.deepEqual((await dest.query(query)).rows, (await pool.query(query)).rows)
        }
        // Verify restored permissions did NOT widen
        const copy = await createPgAppContainer({ pool: dest, ...opts })
        try {
          const app = createPgHonoApp(copy)
          const res = await app.request(`/api/agent/projects/${p1.id}`, {
            headers: { Authorization: 'Bearer ' + legacy.token },
          })
          assert.equal(res.status, 403)
        } finally { await copy.close() }
      })
    } finally { await container.close() }
  }))
})
