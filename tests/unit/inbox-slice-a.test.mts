import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, backup } from 'node:sqlite'
import { normalizeUrl } from '../../server/contexts/inbox/domain/inbox.js'
import { contract } from './inbox-contract.mts'

test('conservative URL keeps exact path, query, hash and non-default ports', () => {
  for (const tail of ['', '/', '/./A/%2f?b=2&a=1#Top', '?a=1#', '#hash']) {
    assert.equal(normalizeUrl('HTTP://EXAMPLE.COM:80' + tail), 'http://example.com' + tail)
    assert.equal(normalizeUrl('HTTPS://EXAMPLE.COM:443' + tail), 'https://example.com' + tail)
    assert.equal(normalizeUrl('https://EXAMPLE.COM:80' + tail), 'https://example.com:80' + tail)
  }
})

test('SQLite v15 backup upgrade and v16 inbox contract', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  process.env.PINBOARD_DATA = dir
  process.env.PINBOARD_TEST_MODE = '1'
  const { migrate, MIGRATIONS } = await import('../../server/migrations.js')
  const old = new DatabaseSync(':memory:')
  migrate(old, MIGRATIONS.slice(0, 15))
  old.exec(`INSERT INTO agent_tokens(name,token_hash,scopes,created_at,expires_at)
    VALUES('old',hex(randomblob(32)),'notes:read',1,2);
    INSERT INTO agent_audit(agent_id,action,occurred_at,status,request_id) VALUES(1,'search',1,200,'old')`)
  const { DB_PATH } = await import('../../server/shared/infrastructure/paths.js')
  assert.equal(DB_PATH, join(dir, 'pinboard.db'))
  await backup(old, DB_PATH)
  old.close()
  const { db } = await import('../../server/db.js')
  try {
    assert.equal(db.prepare('SELECT scopes FROM agent_tokens').get()?.scopes, 'notes:read')
    assert.equal(db.prepare('SELECT request_id FROM agent_audit').get()?.request_id, 'old')
    const { createApp } = await import('../../server/app.js')
    await contract(createApp(), async sql => db.prepare(sql).all())
    const copy = join(dir, 'copy.db')
    await backup(db, copy)
    const restored = new DatabaseSync(copy)
    try {
      for (const table of ['inbox_items', 'agent_tokens', 'agent_audit', 'sqlite_sequence']) {
        const query = 'SELECT * FROM ' + table + ' ORDER BY rowid'
        assert.deepEqual(restored.prepare(query).all(), db.prepare(query).all())
      }
    } finally { restored.close() }
  } finally { db.close() }
})
