import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { evaluate, fixture, parseSpec } from '../../server/contexts/events/domain/automation.js'
import { MIGRATIONS, migrate } from '../../server/migrations.js'
import { PG_IDENTITY_TABLES, PG_HIGH_WATER_IDENTITY_TABLES } from '../../server/db/pg/verify-migration.js'
import { PG_BACKUP_TABLES } from '../../server/contexts/backup/infrastructure/pg-backup-collect.js'

test('v22 upgrades once, PG backup includes automation and protects both ID sequences', () => {
  const db = new DatabaseSync(':memory:')
  try {
    assert.equal(migrate(db, MIGRATIONS.slice(0, 22)), 22)
    assert.equal(migrate(db), 23)
    assert.equal(migrate(db), 23)
    assert.equal(PG_BACKUP_TABLES.length, 59)
    assert.equal(PG_IDENTITY_TABLES.length, 36)
    assert.equal(PG_HIGH_WATER_IDENTITY_TABLES.size, 24)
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
})
