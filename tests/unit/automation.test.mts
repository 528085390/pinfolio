import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { evaluate, fixture, parseSpec } from '../../server/contexts/events/domain/automation.js'
import { MIGRATIONS, migrate } from '../../server/migrations.js'
import { PG_IDENTITY_TABLES, PG_HIGH_WATER_IDENTITY_TABLES } from '../../server/db/pg/verify-migration.js'
import { PG_BACKUP_TABLES } from '../../server/contexts/backup/infrastructure/pg-backup-collect.js'
import { runAutomationContract } from './automation-contract.mts'

test('v22 upgrades once, PG backup includes automation and protects both ID sequences', () => {
  const db = new DatabaseSync(':memory:')
  try {
    assert.equal(migrate(db, MIGRATIONS.slice(0, 22)), 22)
    assert.equal(migrate(db), 25)
    assert.equal(migrate(db), 25)
    assert.equal(PG_BACKUP_TABLES.length, 63)
    assert.equal(PG_IDENTITY_TABLES.length, 39)
    assert.equal(PG_HIGH_WATER_IDENTITY_TABLES.size, 27)
    for (const table of ['automation_rules', 'automation_runs', 'automation_actions']) {
      db.prepare('SELECT * FROM ' + table).all()
      assert.ok(PG_BACKUP_TABLES.some(t => t === table))
    }
  } finally { db.close() }
})

test('rules use literal AND, half-open local overnight windows, fixed placeholders and closed action schema', () => {
  const spec = { name: 'Incident', triggerSpec: { type: 'monitor.incident.opened' },
    conditionSpec: { tag: 'demo', incident: 'down', severity: 'critical', status: 'new', from: '23:00', to: '06:00' },
    actionSpecs: [{ id: 'task', title: '{type} {eventId} {summary}' }] }
  const rule = { ...parseSpec(spec), id: 1, version: 1, enabled: false, createdBy: 'owner', startSeq: 0, updatedAt: '' }
  const fact = { ...fixture(rule), occurredAt: new Date(2026, 3, 1, 23).toISOString(), summary: 'https://example.test' }
  const preview = evaluate(rule, fact)
  assert.ok(preview.matched)
  assert.equal(preview.actions[0].id === 'task' && preview.actions[0].title, 'monitor.incident.opened 0 [url]')
  assert.deepEqual(evaluate(rule, { ...fact, severity: 'info', tags: [], occurredAt: new Date(2026, 3, 2, 6).toISOString() }).reasons,
    ['severity', 'tag', 'window'])
  for (const action of [{ id: 'task', title: '{secret}' }, { id: 'task', title: 'x', assigneeId: 1 },
    { id: 'task', title: 'a'.repeat(201) }, { id: 'notify', channelId: 1, url: 'x' }, { id: 'http' }, { id: 'delete' }])
    assert.throws(() => parseSpec({ ...spec, actionSpecs: [action] }))

  // evaluate() validates notification_event before mapping actions (pure, no side effects in map)
  const notifyRule = {
    ...parseSpec({ ...spec, actionSpecs: [{ id: 'notify', channelId: 1 }] }),
    id: 2, version: 1, enabled: false, createdBy: 'owner', startSeq: 0, updatedAt: '',
  }
  const badNotifyPreview = evaluate(notifyRule, { ...fact, incidentId: undefined, incident: undefined })
  assert.equal(badNotifyPreview.matched, false)
  assert.ok(badNotifyPreview.reasons.includes('notification_event'))
})

test('SQLite v23 automation end-to-end contract, crash recovery, loop & rate limits', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'auto-sqlite-'))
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
  const { createApp, container } = await import('../../server/app.js')
  t.after(() => {
    try { db.close() } catch { /* ignore */ }
    try { rmSync(dataDir, { recursive: true, force: true }) } catch { /* ignore */ }
  })
  const app = createApp()

  // AUTOMATION_WORKER=0 must skip scheduler registration
  assert.ok(!container.monitoring.scheduler.getSnapshots().some(j => j.name === 'automation_rules_worker'))

  const setup = await app.request('/api/auth/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({ password: 'test-password-1234' }),
  })
  assert.equal(setup.status, 200)
  const ownerCookie = setup.headers.get('set-cookie')?.split(';')[0] ?? ''
  assert.ok(ownerCookie)

  const agentRes = await app.request('/api/auth/agents', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://localhost', cookie: ownerCookie },
    body: JSON.stringify({
      name: 'restricted',
      description: 'no automation',
      noteIds: [],
      scopes: ['events:read', 'monitors:read', 'tasks:read'],
      expiresAt: '2035-01-01T00:00:00Z',
    }),
  })
  assert.equal(agentRes.status, 201)
  const { token: agentBearer } = await agentRes.json() as { token: string }
  const { automationStore } = await import('../../server/contexts/events/infrastructure/automation-store.js')
  const { sqliteRunner } = await import('../../server/contexts/events/infrastructure/event-store.js')
  const { withTransaction } = await import('../../server/db.js')
  const directStore = automationStore(sqliteRunner((sql, args) => db.prepare(sql).all(...args.map(v => typeof v === 'boolean' ? Number(v) : v)), withTransaction), false)

  await runAutomationContract({
    app,
    automation: container.identity.automation,
    ownerCookie,
    agentBearer,
    verifyReleaseRollback: async (ruleId, runId, eventId) => {
      const snap = JSON.parse(String((db.prepare('SELECT snapshot FROM automation_runs WHERE id=?').get(runId) as { snapshot: string }).snapshot))
      const claimed = { runId, ruleId, eventId, actionId: 'task' as const, operationKey: `event:${eventId}:create_task:owner`, attempt: 1, snapshot: snap, startedAt: new Date().toISOString() }
      const out = await directStore.executeAction(claimed)
      assert.deepEqual(out, { ok: false, error: 'rule_disabled' })
      await directStore.releaseAction(claimed)
    },
    count: async (sql, args = []) => Number((db.prepare(sql).get(...args) as { c: number }).c),
    exec: async (sql, args = []) => { db.prepare(sql).run(...args) },
    seedMonitor: async (name, group) => {
      const now = new Date().toISOString()
      const r = db.prepare(
        `INSERT INTO monitors(name,type,url,interval,retry_interval,active,group_name,created_at,updated_at)
         VALUES(?,'http','https://example.test',60,5,1,?,?,?)`,
      ).run(name, group ?? '', now, now)
      return Number(r.lastInsertRowid)
    },
    seedChannel: async (kind, enabled, events) => {
      const r = db.prepare(
        `INSERT INTO notification_channels(kind,enabled,events,target,gap,retries,timeout)
         VALUES(?,?,?,'enc:v1:secret-placeholder',30,3,10)`,
      ).run(kind, enabled ? 1 : 0, ',' + events.join(',') + ',')
      return Number(r.lastInsertRowid)
    },
    publishMonitorEvent: async ({ monitorId, incidentId, type, kind, endReason, summary }) => {
      const res = await container.identity.events.publish({
        type,
        source: 'monitor',
        sourceKey: `monitor:incident:${incidentId}:${type.endsWith('opened') ? 'opened' : 'closed'}`,
        resourceKind: 'monitor',
        resourceId: String(monitorId),
        occurredAt: new Date().toISOString(),
        severity: type.endsWith('opened') ? 'critical' : 'info',
        summary: summary ?? `${type} ${incidentId}`,
        payload: { incidentId, monitorId, kind, ...(endReason ? { endReason } : {}) },
      })
      return { id: res.id, publishSeq: res.publishSeq }
    },
    publishTaskEvent: async (taskId, summary) => {
      const res = await container.identity.events.publish({
        type: 'task.overdue',
        source: 'task',
        sourceKey: `task:${taskId}:overdue:test`,
        resourceKind: 'task',
        resourceId: String(taskId),
        occurredAt: new Date().toISOString(),
        severity: 'warning',
        summary: summary ?? `Task ${taskId} overdue`,
        payload: { taskId },
      })
      return { id: res.id, publishSeq: res.publishSeq }
    },
  })
})
