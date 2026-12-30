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

      // SQL 语句级核验（PG17）：claim 仅查一次最近 attempt，steady-state heartbeat 跳过无变化 UPDATE tasks
      const { pgQueue } = await import('../../server/contexts/queue/infrastructure/queue-store.js')
      const { createHash } = await import('node:crypto')
      const { PgUnitOfWork } = await import('../../server/db/pg/index.js')
      const seenSql: string[] = []
      const baseUow = new PgUnitOfWork(pool)
      const spyUow = {
        query: (sql: string, params?: readonly unknown[]) => {
          seenSql.push(sql)
          return baseUow.query(sql, params)
        },
        withTransaction: async <T,>(fn: (tx: any) => Promise<T>) =>
          baseUow.withTransaction(async (tx) => fn({
            query: (sql: string, params?: readonly unknown[]) => {
              seenSql.push(sql)
              return tx.query(sql, params)
            },
          })),
      }
      const spyQ = pgQueue(spyUow as any)
      const spyTaskId = Number((await pool.query<{ id: string }>(
        `INSERT INTO tasks(title,created_by_kind,created_by_id,assignee_kind,assignee_id,queue_enabled,queue_state,created_at,updated_at)
         VALUES ('pg-spy-q','owner','owner','agent','1',1,'queued',NOW(),NOW()) RETURNING id`,
      )).rows[0]!.id)
      const proof = 'pfl_' + 'y'.repeat(43)
      const leaseIdHash = createHash('sha256').update(proof).digest('hex')
      seenSql.length = 0
      const spyClaim = await spyQ.claim({
        agentId: 1, taskId: spyTaskId, version: undefined, workerId: 'pg-spy-w', operationId: undefined, leaseProof: proof, leaseIdHash,
        key: { keyHash: createHash('sha256').update('pg-spy-c1').digest('hex'), inputHash: createHash('sha256').update('pi1').digest('hex') },
        requestId: 'pg-spy-req-c1',
      })
      const attemptLookupCount = seenSql.filter((s) => /FROM queue_attempts WHERE task_id = \$1/i.test(s) && !/state IN/i.test(s)).length
      assert.equal(attemptLookupCount, 1, `PG claim 只应查 1 次最近 attempt，实际:\n${seenSql.join('\n')}`)

      seenSql.length = 0
      const hb1 = await spyQ.heartbeat({
        agentId: 1, attemptId: Number(spyClaim.result.attemptId), fencingEpoch: Number(spyClaim.result.fencingEpoch),
        leaseProof: proof, leaseIdHash, version: 1, taskVersion: undefined, progress: 'pg-first',
        checkpointRef: undefined, externalRunId: undefined,
        key: { keyHash: createHash('sha256').update('pg-spy-hb1').digest('hex'), inputHash: createHash('sha256').update('pih1').digest('hex') },
        requestId: 'pg-spy-req-hb1',
      })
      assert.equal(seenSql.filter((s) => /UPDATE tasks SET queue_state='running'/i.test(s)).length, 1, 'PG 首次心跳应更新 queue_state 为 running')

      seenSql.length = 0
      await spyQ.heartbeat({
        agentId: 1, attemptId: Number(spyClaim.result.attemptId), fencingEpoch: Number(spyClaim.result.fencingEpoch),
        leaseProof: proof, leaseIdHash, version: Number(hb1.result.version), taskVersion: undefined, progress: 'pg-second',
        checkpointRef: undefined, externalRunId: undefined,
        key: { keyHash: createHash('sha256').update('pg-spy-hb2').digest('hex'), inputHash: createHash('sha256').update('pih2').digest('hex') },
        requestId: 'pg-spy-req-hb2',
      })
      assert.equal(seenSql.filter((s) => /UPDATE tasks SET queue_state='running'/i.test(s)).length, 0, 'PG 已为 running 时纯心跳应跳过无变化 UPDATE tasks')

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
