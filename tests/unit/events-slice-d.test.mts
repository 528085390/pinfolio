import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, backup } from 'node:sqlite'
import { sliceDContract, runCliAndMcpSubprocessSmoke } from './events-slice-d-contract.mts'

test('SQLite v18 upgrade and v19 events Slice D contract + CLI/MCP smoke', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'events-d-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  process.env.PINBOARD_DATA = dir
  process.env.PINBOARD_TEST_MODE = '1'
  const { migrate, MIGRATIONS } = await import('../../server/migrations.js')
  const old = new DatabaseSync(':memory:')
  migrate(old, MIGRATIONS.slice(0, 18))
  old.exec(`INSERT INTO agent_tokens(name,token_hash,scopes,created_at,expires_at)
    VALUES('legacy-v18',hex(randomblob(32)),'notes:read',1,2)`)
  const { DB_PATH } = await import('../../server/shared/infrastructure/paths.js')
  await backup(old, DB_PATH)
  old.close()

  const { db, withTransaction } = await import('../../server/db.js')
  const { createApp, container, startServer } = await import('../../server/app.js')
  const { publishEventInSqliteTx } = await import('../../server/contexts/events/infrastructure/event-store.js')
  try {
    assert.equal(db.prepare('SELECT scopes FROM agent_tokens').get()?.scopes, 'notes:read')
    const app = createApp()
    const { aFull } = await sliceDContract(
      app,
      async sql => db.prepare(sql).all() as Array<Record<string, unknown>>,
      {
        createMonitor: async name => container.monitoring.store.insertMonitor({ name, type: 'http', url: 'https://example.com', active: 1 }),
        triggerIncident: async (monitorId, status, timeIso) => {
          container.monitoring.store.recordHeartbeat({
            monitor_id: monitorId, status, ping: 10, msg: '', time: timeIso, duration: 10, down_count: status === 0 ? 1 : 0,
            outbound_mode: null, outbound_result: null, outbound_version: null,
          })
          container.monitoring.store.projectBeat(monitorId)
        },
        scanOverdue: async nowIso => container.identity.events.scanOverdueTasks(nowIso),
        setRetentionFloor: async seq => { db.prepare('UPDATE event_publish_state SET retention_floor_seq=? WHERE id=1').run(seq) },
        publishRaw: async input => withTransaction(() => publishEventInSqliteTx(
          (sql, args) => db.prepare(sql).all(...args.map(v => typeof v === 'boolean' ? Number(v) : v)) as Array<Record<string, unknown>>,
          input,
        )),
      },
    )

    // Real HTTP server smoke for CLI + stdio MCP subprocesses
    const handle = await startServer({ port: 0, hostname: '127.0.0.1' })
    try {
      const subRes = await app.request('/api/agent/subscriptions', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + aFull.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'cli-sub', startMode: 'now' }),
      })
      const sub = (await subRes.json()) as { id: number }
      await runCliAndMcpSubprocessSmoke(handle.url, aFull.token, sub.id)
    } finally {
      await handle.close()
    }
  } finally {
    db.close()
  }
})
