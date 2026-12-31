import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInboxTaskDispatchContract } from './inbox-task-dispatch-contract.mts'

test('SQLite inbox-to-task atomic dispatch contract (Issue #53)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-dispatch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  process.env.PINBOARD_DATA = dir
  process.env.PINBOARD_TEST_MODE = '1'
  const { db } = await import('../../server/db.js')
  try {
    const { createApp } = await import('../../server/app.js')
    await runInboxTaskDispatchContract(createApp(), async q => db.prepare(q).all() as readonly Record<string, unknown>[], false)
  } finally {
    db.close()
  }
})
