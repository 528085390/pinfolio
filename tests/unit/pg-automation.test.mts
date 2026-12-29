import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runAutomationContract } from './automation-contract.mts'
import { localPgOnly } from './pg-availability.mts'

const pgSql = (sql: string) => {
  let i = 0
  return sql.replace(/\?/g, () => '$' + ++i)
}

test('PG 0013 automation contract, crash recovery, loop/rate limits and backup/restore', localPgOnly, async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'auto-pg-'))
  const prevWorker = process.env.AUTOMATION_WORKER
  process.env.PINBOARD_DATA = dataDir
  process.env.AUTOMATION_WORKER = '0'
  t.after(() => {
    if (prevWorker === undefined) delete process.env.AUTOMATION_WORKER
    else process.env.AUTOMATION_WORKER = prevWorker
    rmSync(dataDir, { recursive: true, force: true })
  })

  const { createPgAppContainer } = await import('../../server/bootstrap/pg-container.js')
  const { createPgHonoApp } = await import('../../server/bootstrap/pg-app.js')
  const { withTempPgCluster, withTestPgSchema } = await import('../helpers/pg-test-harness.mts')
  const { collectPgBackup } = await import('../../server/contexts/backup/infrastructure/pg-backup-collect.js')
  const { restorePgBackup } = await import('../../server/contexts/backup/infrastructure/pg-backup-restore.js')

  await withTempPgCluster(config => withTestPgSchema(config, async pool => {
    const container = await createPgAppContainer({ pool, dataDir, testMode: true, ownsPool: false })
    try {
      const app = createPgHonoApp(container)
      assert.ok(!container.scheduler.getSnapshots().some(j => j.name === 'automation_rules_worker'))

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
          name: 'restricted-pg',
          description: 'no automation',
          noteIds: [],
          scopes: ['events:read', 'monitors:read', 'tasks:read'],
          expiresAt: '2035-01-01T00:00:00Z',
        }),
      })
      assert.equal(agentRes.status, 201)
      const { token: agentBearer } = await agentRes.json() as { token: string }
      const { automationStore } = await import('../../server/contexts/events/infrastructure/automation-store.js')
      const { pgRunner } = await import('../../server/contexts/events/infrastructure/event-store.js')
      const directStore = automationStore(pgRunner(container.uow), true)

      await runAutomationContract({
        app,
        automation: container.identity.automation,
        ownerCookie,
        agentBearer,
        verifyReleaseRollback: async (ruleId, runId, eventId) => {
          const snapRow = (await pool.query('SELECT snapshot FROM automation_runs WHERE id=$1', [runId])).rows[0] as { snapshot: string }
          const claimed = { runId, ruleId, eventId, actionId: 'task' as const, operationKey: `event:${eventId}:create_task:owner`, attempt: 1, snapshot: JSON.parse(snapRow.snapshot), startedAt: new Date().toISOString() }
          const out = await directStore.executeAction(claimed)
          assert.deepEqual(out, { ok: false, error: 'rule_disabled' })
          await directStore.releaseAction(claimed)
        },
        count: async (sql, args = []) => Number(((await pool.query(pgSql(sql), args)).rows[0] as { c: string | number }).c),
        exec: async (sql, args = []) => { await pool.query(pgSql(sql), args) },
        seedMonitor: async (name, group) => {
          const now = new Date().toISOString()
          const r = await pool.query(
            `INSERT INTO monitors(name,type,url,interval,retry_interval,active,group_name,created_at,updated_at)
             VALUES($1,'http','https://example.test',60,5,TRUE,$2,$3,$4) RETURNING id`,
            [name, group ?? '', now, now],
          )
          return Number((r.rows[0] as { id: string }).id)
        },
        seedChannel: async (kind, enabled, events) => {
          const r = await pool.query(
            `INSERT INTO notification_channels(kind,enabled,events,target,gap,retries,timeout)
             VALUES($1,$2,$3,'enc:v1:secret-placeholder',30,3,10) RETURNING id`,
            [kind, enabled ? 1 : 0, ',' + events.join(',') + ','],
          )
          return Number((r.rows[0] as { id: string }).id)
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

      // Backup & independent PG schema restore with sequence calibration
      const archive = await collectPgBackup({ pool, dataDir, outputDir: dataDir, date: new Date(), instanceId: 'auto-test' })
      await withTestPgSchema(config, async dest => {
        const report = await restorePgBackup({ pool: dest, file: archive.file })
        assert.ok(report.ok, report.errors.join('; '))
        assert.ok(report.sequencesCalibrated.includes('automation_rules'))
        assert.ok(report.sequencesCalibrated.includes('automation_runs'))
        for (const table of ['automation_rules', 'automation_runs']) {
          const q = `SELECT * FROM ${table} ORDER BY id`
          assert.deepEqual((await dest.query(q)).rows, (await pool.query(q)).rows)
        }
        const aQ = 'SELECT * FROM automation_actions ORDER BY run_id, action_id'
        assert.deepEqual((await dest.query(aQ)).rows, (await pool.query(aQ)).rows)
      })
    } finally { await container.close() }
  }))
})
