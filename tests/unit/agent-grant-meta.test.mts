import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runAgentGrantMetaContract } from './agent-grant-meta-contract.mts'

test('SQLite Issue #41 agent grant notes project filter, includeMeta, and ACL contract', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-grant-meta-sqlite-'))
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
  await runAgentGrantMetaContract(app, async (sql) => db.prepare(sql).all() as any[])
})
