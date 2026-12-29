import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MIGRATIONS, migrate } from '../../server/migrations.js'
import { runNoteScopeContract } from './note-scope-contract.mts'

test('SQLite v26 -> v27 migration adds notes.scope idempotently and preserves rows', () => {
  const db = new DatabaseSync(':memory:')
  try {
    assert.equal(migrate(db, MIGRATIONS.slice(0, 26)), 26)
    db.prepare(
      "INSERT INTO notes(content,pinned,archived,done,created_at,updated_at) VALUES ('legacy',0,0,0,'2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z')",
    ).run()
    assert.equal(migrate(db), 27)
    assert.equal(migrate(db), 27)
    const row = db.prepare('SELECT id, content, scope FROM notes').get() as any
    assert.equal(row.content, 'legacy')
    assert.equal(row.scope, 'normal')
    assert.throws(() => {
      db.prepare("UPDATE notes SET scope = 'invalid' WHERE id = ?").run(row.id)
    })
  } finally {
    db.close()
  }
})

test('SQLite note scope full contract (3 projects, PDF, multi-project, orphan, search, views, Agent ACL, 500+ notes)', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'note-scope-sqlite-'))
  const prevData = process.env.PINBOARD_DATA
  const prevWorker = process.env.AUTOMATION_WORKER
  process.env.PINBOARD_DATA = dataDir
  process.env.AUTOMATION_WORKER = '0'
  t.after(() => {
    if (prevData === undefined) delete process.env.PINBOARD_DATA
    else process.env.PINBOARD_DATA = prevData
    if (prevWorker === undefined) delete process.env.AUTOMATION_WORKER
    else process.env.AUTOMATION_WORKER = prevWorker
  })

  const { db } = await import('../../server/db.js')
  const { createApp } = await import('../../server/app.js')
  t.after(() => {
    try { db.close() } catch { /* ignore */ }
    try { rmSync(dataDir, { recursive: true, force: true }) } catch { /* ignore */ }
  })

  const app = createApp()
  await runNoteScopeContract(app, async (sql) => db.prepare(sql).all() as any[])
})
