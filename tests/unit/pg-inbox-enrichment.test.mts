import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runBatchQueueContract, runInboxEnrichmentHttpContract } from './inbox-enrichment-contract.mts'
import { localPgOnly } from './pg-availability.mts'

test('PG 0012 inbox enrichment contract, 24-item batch queue and backup/restore', localPgOnly, async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'inbox-enrich-pg-'))
  process.env.PINBOARD_DATA = dataDir
  delete process.env.INBOX_URL_EXTRACT
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))

  const { createPgAppContainer } = await import('../../server/bootstrap/pg-container.js')
  const { createPgHonoApp } = await import('../../server/bootstrap/pg-app.js')
  const { withTempPgCluster, withTestPgSchema } = await import('../helpers/pg-test-harness.mts')
  const { collectPgBackup } = await import('../../server/contexts/backup/infrastructure/pg-backup-collect.js')
  const { restorePgBackup } = await import('../../server/contexts/backup/infrastructure/pg-backup-restore.js')
  const { pgEnrichmentStore, defaultExtractAttachment } = await import('../../server/contexts/inbox/infrastructure/enrichment-store.js')
  const { InboxEnrichmentService } = await import('../../server/contexts/inbox/application/enrichment.js')
  const { receiptHash } = await import('../../server/contexts/identity/domain/tokens.js')
  const { loadKey } = await import('../../server/secrets/key.js')

  await withTempPgCluster(config => withTestPgSchema(config, async pool => {
    const opts = { dataDir, testMode: true, ownsPool: false }
    const container = await createPgAppContainer({ pool, ...opts })
    try {
      await runInboxEnrichmentHttpContract(createPgHonoApp(container))

      // Orphan sweep must protect staging inbox attachments
      const stagedAtt = (await pool.query("SELECT attachment_id FROM inbox_attachments WHERE state='staging' LIMIT 1")).rows[0] as { attachment_id: string }
      assert.ok(stagedAtt?.attachment_id)
      await container.notes.attachmentsStore.sweepPgAttachments({ now: Date.now() + 30 * 86400_000, ttlDays: 7 })
      const check = (await pool.query('SELECT id FROM attachments WHERE id=$1', [Number(stagedAtt.attachment_id)])).rows
      assert.equal(check.length, 1, 'Staged inbox attachment must survive PG orphan sweep')

      // 24-item batch queue contract
      await runBatchQueueContract({
        createItem: async i => {
          const now = new Date().toISOString()
          const row = (await pool.query(
            `INSERT INTO inbox_items(title,content,source_type,content_fingerprint,space_key,
             created_by_kind,created_by_id,created_by_name,captured_at,updated_at)
             VALUES($1,$2,'text',$3,'owner','owner','owner','owner',$4,$5) RETURNING id`,
            [`Batch ${i}`, `Content ${i}`, `fp-pg-batch-${i}`, now, now],
          )).rows[0] as { id: string }
          return Number(row.id)
        },
        createService: (provider, timeoutMs) => new InboxEnrichmentService({
          store: pgEnrichmentStore(container.uow),
          hash: receiptHash,
          ownerKey: () => loadKey(dataDir).toString('hex'),
          readAttachmentBytes: async () => null,
          extractAttachment: defaultExtractAttachment,
          providers: { rules: provider },
          concurrency: 4,
          timeoutMs,
        }),
        forceUnfinished: async jobId => {
          await pool.query("UPDATE inbox_enrichments SET status='running', error_code=NULL, finished_at=NULL WHERE id=$1", [jobId])
        },
      })

      // Stale pending upload intent (>30 min) expires safely on PG17 without touching active/fresh intents
      const pgNow = new Date().toISOString()
      const pgOld = new Date(Date.now() - 31 * 60 * 1000).toISOString()
      const expItem = (await pool.query(
        `INSERT INTO inbox_items(title,content,source_type,content_fingerprint,space_key,
         created_by_kind,created_by_id,created_by_name,captured_at,updated_at)
         VALUES('PG Expiry','Body','text','fp-pg-exp','owner','owner','owner','owner',$1,$2) RETURNING id`,
        [pgNow, pgNow],
      )).rows[0] as { id: string }
      await pool.query(
        `INSERT INTO inbox_upload_intents(item_id,client_intent_key,file_name,expected_bytes,mime,state,created_at,updated_at,finished_at)
         VALUES($1,'stale-pg','stale.txt',10,'text/plain','pending',$2,$2,NULL),
               ($1,'fresh-pg','fresh.txt',10,'text/plain','pending',$3,$3,NULL)`,
        [Number(expItem.id), pgOld, pgNow],
      )
      const expSvc = new InboxEnrichmentService({
        store: pgEnrichmentStore(container.uow),
        hash: receiptHash,
        ownerKey: () => loadKey(dataDir).toString('hex'),
        readAttachmentBytes: async () => null,
        extractAttachment: defaultExtractAttachment,
      })
      const listed = await expSvc.listAttachmentsWithIntents(String(expItem.id))
      assert.equal(listed.uploadIntents.find(u => u.key === 'stale-pg')?.state, 'failed')
      assert.equal(listed.uploadIntents.find(u => u.key === 'stale-pg')?.errorCode, 'upload_intent_expired')
      assert.equal(listed.uploadIntents.find(u => u.key === 'fresh-pg')?.state, 'pending')

      // Backup & independent schema restore with sequence calibration
      const archive = await collectPgBackup({ pool, dataDir, outputDir: dataDir, date: new Date(), instanceId: 'enrich-test' })
      await withTestPgSchema(config, async dest => {
        const report = await restorePgBackup({ pool: dest, file: archive.file })
        assert.ok(report.ok, report.errors.join('; '))
        assert.ok(report.sequencesCalibrated.includes('inbox_attachments'))
        assert.ok(report.sequencesCalibrated.includes('inbox_enrichments'))
        assert.ok(report.sequencesCalibrated.includes('inbox_upload_intents'))
        for (const table of ['inbox_items', 'inbox_attachments', 'inbox_enrichments', 'inbox_upload_intents']) {
          const q = `SELECT * FROM ${table} ORDER BY id`
          assert.deepEqual((await dest.query(q)).rows, (await pool.query(q)).rows)
        }
      })
    } finally { await container.close() }
  }))
})
