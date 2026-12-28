import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, backup } from 'node:sqlite'
import { calendar } from '../../server/contexts/tasks/domain/task.js'
import { contract } from './tasks-contract.mts'

test('SQLite v16 backup upgrade and v17 tasks contract', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tasks-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  process.env.PINBOARD_DATA = dir
  process.env.PINBOARD_TEST_MODE = '1'
  const { migrate, MIGRATIONS } = await import('../../server/migrations.js')
  const old = new DatabaseSync(':memory:')
  migrate(old, MIGRATIONS.slice(0, 16))
  old.exec(`INSERT INTO agent_tokens(name,token_hash,scopes,created_at,expires_at)
    VALUES('old',hex(randomblob(32)),'notes:read',1,2);
    INSERT INTO agent_audit(agent_id,action,occurred_at,status,request_id) VALUES(1,'search',1,200,'old')`)
  old.exec(`INSERT INTO inbox_items(title,content,source_type,content_fingerprint,space_key,created_by_kind,captured_at,updated_at)
    VALUES ('legacy','body','text','finger','owner','owner',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
    UPDATE sqlite_sequence SET seq=110 WHERE name='inbox_items'`)
  const { DB_PATH } = await import('../../server/shared/infrastructure/paths.js')
  assert.equal(DB_PATH, join(dir, 'pinboard.db'))
  await backup(old, DB_PATH)
  old.close()
  const { db } = await import('../../server/db.js')
  try {
    assert.equal(db.prepare('SELECT scopes FROM agent_tokens').get()?.scopes, 'notes:read')
    assert.equal(db.prepare('SELECT request_id FROM agent_audit').get()?.request_id, 'old')
    assert.equal(db.prepare("SELECT seq FROM sqlite_sequence WHERE name='inbox_items'").get()?.seq, 110)
    assert.equal(db.prepare('SELECT title FROM inbox_items').get()?.title, 'legacy')
    const { createApp } = await import('../../server/app.js')
    await contract(createApp(), async sql => db.prepare(sql).all())
    const copy = join(dir, 'copy.db')
    await backup(db, copy)
    const restored = new DatabaseSync(copy)
    try {
      for (const table of ['tasks','task_dependencies','task_activities','inbox_items', 'agent_tokens', 'agent_audit', 'sqlite_sequence']) {
        const query = 'SELECT * FROM ' + table + ' ORDER BY rowid'
        assert.deepEqual(restored.prepare(query).all(), db.prepare(query).all())
      }
    } finally { restored.close() }
  } finally { db.close() }
})

test('Shanghai day rolls over at 16:00 UTC', () => {
  const before = calendar(new Date('2026-12-31T15:59:59.999Z'))
  const after = calendar(new Date('2026-12-31T16:00:00Z'))
  assert.equal(before.today,'2026-12-31')
  assert.equal(after.today,'2027-01-01')
  assert.equal(before.end,after.start)
  assert.equal(after.start,after.now)
})
