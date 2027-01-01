import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executionContract } from './tasks-execution-contract.mts'

test('SQLite tasks execution classification and filtering contract (Issue #54)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tasks-exec-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  process.env.PINBOARD_DATA = dir
  process.env.PINBOARD_TEST_MODE = '1'
  const { db } = await import('../../server/db.js')
  try {
    const { createApp } = await import('../../server/app.js')
    await executionContract(createApp(), async sql => db.prepare(sql).all())
  } finally {
    db.close()
  }
})
