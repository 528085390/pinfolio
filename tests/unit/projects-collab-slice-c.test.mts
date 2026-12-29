import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, backup } from 'node:sqlite'
import { sliceCContract } from './projects-collab-contract.mts'

test('SQLite v17 backup upgrade and v18 projects/collab contract', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'proj-c-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  process.env.PINBOARD_DATA = dir
  process.env.PINBOARD_TEST_MODE = '1'
  writeFileSync(join(dir, 'services.json'), JSON.stringify({
    servers: [{ id: 'host-alpha', name: 'SECRET_HOST_ALPHA', vendor: '', ip: '127.0.0.1', user: 'root' }],
    services: [{ id: 'svc-alpha', name: 'SECRET_SERVICE_ALPHA', kind: 'service', summary: '' }],
    deploys: [],
  }))
  writeFileSync(join(dir, 'metrics.json'), JSON.stringify({
    hosts: [{ id: 'host-alpha', label: 'SECRET_HOST_ALPHA', note: '', paused: false, units: [], disks: [] }],
  }))
  const { migrate, MIGRATIONS } = await import('../../server/migrations.js')
  const old = new DatabaseSync(':memory:')
  migrate(old, MIGRATIONS.slice(0, 17))
  old.exec(`INSERT INTO agent_tokens(name,token_hash,scopes,created_at,expires_at)
    VALUES('legacy-v17',hex(randomblob(32)),'notes:read',1,2)`)
  const { DB_PATH } = await import('../../server/shared/infrastructure/paths.js')
  await backup(old, DB_PATH)
  old.close()

  const { db } = await import('../../server/db.js')
  try {
    assert.equal(db.prepare('SELECT scopes FROM agent_tokens').get()?.scopes, 'notes:read')
    const { createApp } = await import('../../server/app.js')
    await sliceCContract(createApp(), async sql => db.prepare(sql).all(), {
      seedService: async () => {},
      seedHost: async () => {},
    })
    const copy = join(dir, 'copy-v18.db')
    await backup(db, copy)
    const restored = new DatabaseSync(copy)
    try {
      for (const table of ['resource_relations', 'relation_receipts', 'projects', 'project_links', 'task_progress_notes', 'agent_proposals', 'agent_tokens', 'sqlite_sequence']) {
        const q = 'SELECT * FROM ' + table + ' ORDER BY rowid'
        assert.deepEqual(restored.prepare(q).all(), db.prepare(q).all())
      }
    } finally { restored.close() }
  } finally { db.close() }
})
