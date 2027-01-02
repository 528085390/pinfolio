import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runIssue635Contract } from './issue635-contract.mts'

test('SQLite #635 contract: scoped tag counts, safe note titles, archived result notes, guarded delete, workflow completion', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'issue635-sqlite-'))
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
  await runIssue635Contract(app, async (sql) => db.prepare(sql).all() as any[])
})
