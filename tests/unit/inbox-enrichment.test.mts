import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, backup } from 'node:sqlite'
import { runBatchQueueContract, runInboxEnrichmentHttpContract } from './inbox-enrichment-contract.mts'

test('SQLite v20->v22 upgrade, smart inbox HTTP contract, 24-item batch queue, orphan sweep protection & backup', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-enrich-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  process.env.PINBOARD_DATA = dir
  process.env.PINBOARD_TEST_MODE = '1'
  delete process.env.INBOX_URL_EXTRACT

  const { migrate, MIGRATIONS } = await import('../../server/migrations.js')
  const { DB_PATH } = await import('../../server/shared/infrastructure/paths.js')
  assert.equal(DB_PATH, join(dir, 'pinboard.db'))

  // Upgrade from v20 (without v21, reserved for #27) to v22
  const old = new DatabaseSync(':memory:')
  migrate(old, MIGRATIONS.filter(m => m.version <= 20))
  assert.equal(old.prepare('PRAGMA user_version').get()?.user_version, 20)
  await backup(old, DB_PATH)
  old.close()

  const { db, withTransaction } = await import('../../server/db.js')
  try {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 28)
    const { createApp } = await import('../../server/app.js')
    await runInboxEnrichmentHttpContract(createApp())

    // Orphan sweep must protect staging inbox attachments even after TTL days
    const { sweepAttachments } = await import('../../server/attachments/store.js')
    const stagedAtt = db.prepare("SELECT attachment_id FROM inbox_attachments WHERE state='staging' LIMIT 1").get() as { attachment_id: number }
    assert.ok(stagedAtt?.attachment_id)
    const future = Date.now() + 30 * 86400_000
    await sweepAttachments(future, 7)
    const stillExists = db.prepare('SELECT id FROM attachments WHERE id=?').get(stagedAtt.attachment_id)
    assert.ok(stillExists, 'Staged inbox attachment must survive orphan sweep')

    // 24-item batch queue contract (3 simulated timeouts, 1 invalid JSON, retry, restart recovery)
    const { sqliteEnrichmentStore, defaultExtractAttachment } = await import('../../server/contexts/inbox/infrastructure/enrichment-store.js')
    const { InboxEnrichmentService } = await import('../../server/contexts/inbox/application/enrichment.js')
    const { receiptHash } = await import('../../server/contexts/identity/domain/tokens.js')
    const { loadKey } = await import('../../server/secrets/key.js')

    await runBatchQueueContract({
      createItem: async i => {
        const now = new Date().toISOString()
        const row = db.prepare(`INSERT INTO inbox_items(title,content,source_type,content_fingerprint,space_key,
          created_by_kind,created_by_id,created_by_name,captured_at,updated_at)
          VALUES(?,?,'text',?,'owner','owner','owner','owner',?,?) RETURNING id`)
          .get(`Batch ${i}`, `Content ${i}`, `fp-batch-${i}`, now, now) as { id: number }
        return row.id
      },
      createService: (provider, timeoutMs) => new InboxEnrichmentService({
        store: sqliteEnrichmentStore((sql, args) => db.prepare(sql).all(...args), withTransaction),
        hash: receiptHash,
        ownerKey: () => loadKey(dir).toString('hex'),
        readAttachmentBytes: async () => null,
        extractAttachment: defaultExtractAttachment,
        providers: { rules: provider },
        concurrency: 4,
        timeoutMs,
      }),
      forceUnfinished: async jobId => {
        db.prepare("UPDATE inbox_enrichments SET status='running', error_code=NULL, finished_at=NULL WHERE id=?").run(jobId)
      },
    })

    // Stale pending upload intent (>30 min) expires safely to failed without touching fresh pending intents
    const nowIso = new Date().toISOString()
    const oldIso = new Date(Date.now() - 31 * 60 * 1000).toISOString()
    const expItem = db.prepare(`INSERT INTO inbox_items(title,content,source_type,content_fingerprint,space_key,
      created_by_kind,created_by_id,created_by_name,captured_at,updated_at)
      VALUES('Expiry test','Body','text','fp-exp-test','owner','owner','owner','owner',?,?) RETURNING id`)
      .get(nowIso, nowIso) as { id: number }
    db.prepare(`INSERT INTO inbox_upload_intents(item_id,client_intent_key,file_name,expected_bytes,mime,state,created_at,updated_at,finished_at)
      VALUES(?,'stale-k','stale.txt',10,'text/plain','pending',?,?,NULL)`).run(expItem.id, oldIso, oldIso)
    db.prepare(`INSERT INTO inbox_upload_intents(item_id,client_intent_key,file_name,expected_bytes,mime,state,created_at,updated_at,finished_at)
      VALUES(?,'fresh-k','fresh.txt',10,'text/plain','pending',?,?,NULL)`).run(expItem.id, nowIso, nowIso)
    const expSvc = new InboxEnrichmentService({
      store: sqliteEnrichmentStore((sql, args) => db.prepare(sql).all(...args), withTransaction),
      hash: receiptHash,
      ownerKey: () => loadKey(dir).toString('hex'),
      readAttachmentBytes: async () => null,
      extractAttachment: defaultExtractAttachment,
    })
    const listed = await expSvc.listAttachmentsWithIntents(String(expItem.id))
    const staleRow = listed.uploadIntents.find(u => u.key === 'stale-k')
    const freshRow = listed.uploadIntents.find(u => u.key === 'fresh-k')
    assert.equal(staleRow?.state, 'failed')
    assert.equal(staleRow?.errorCode, 'upload_intent_expired')
    assert.equal(freshRow?.state, 'pending')
    // Active in-flight stream must never be expired even with ttlMs=0
    expSvc.markUploadStreamActive(expItem.id, 'fresh-k', true)
    assert.equal(await expSvc.expireStaleUploadIntents(expItem.id, 0), 0)
    expSvc.markUploadStreamActive(expItem.id, 'fresh-k', false)
    assert.equal(await expSvc.expireStaleUploadIntents(expItem.id, 0), 1)

    // SQLite backup round-trip keeps inbox_attachments and inbox_enrichments intact
    const copy = join(dir, 'backup.db')
    await backup(db, copy)
    const restored = new DatabaseSync(copy)
    try {
      for (const table of ['inbox_items', 'inbox_attachments', 'inbox_enrichments', 'inbox_upload_intents']) {
        const q = `SELECT * FROM ${table} ORDER BY id`
        assert.deepEqual(restored.prepare(q).all(), db.prepare(q).all())
      }
    } finally { restored.close() }
  } finally { db.close() }
})

test('safe URL extractor blocks localhost, private IPs, cloud metadata and redirect hops to loopback', async t => {
  const server = createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: 'http://127.0.0.1:80/secret' })
      res.end()
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end('<html><script>bad()</script><body>Hello</body></html>')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  t.after(() => server.close())
  const port = (server.address() as { port: number }).port

  const { createSafeUrlExtractor } = await import('../../server/contexts/inbox/infrastructure/enrichment-store.js')
  const extract = createSafeUrlExtractor()
  const ac = new AbortController()
  for (const target of [
    `http://127.0.0.1:${port}/`,
    `http://localhost:${port}/`,
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.1/internal',
    'file:///etc/passwd',
    'ftp://example.com/a',
    `http://127.0.0.1:${port}/redirect`,
  ]) {
    await assert.rejects(() => extract(target, ac.signal), Error, `Should block ${target}`)
  }
})
