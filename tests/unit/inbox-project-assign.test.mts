import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInboxProjectAssignContract } from './inbox-project-assign-contract.mts'

test('SQLite inbox direct project assignment contract (Issue #47)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-proj-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  process.env.PINBOARD_DATA = dir
  process.env.PINBOARD_TEST_MODE = '1'
  const { db } = await import('../../server/db.js')
  try {
    const { createApp } = await import('../../server/app.js')
    await runInboxProjectAssignContract(createApp(), async q => db.prepare(q).all(), false)
  } finally {
    db.close()
  }
})
