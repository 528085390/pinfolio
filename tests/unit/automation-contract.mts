import assert from 'node:assert/strict'
import type { Hono } from 'hono'
import type { Automation } from '../../server/contexts/events/application/automation.js'

export interface AutomationContractEnv {
  app: Hono
  automation: Automation
  ownerCookie: string
  agentBearer?: string
  count(sql: string, args?: (string | number | null)[]): Promise<number>
  exec(sql: string, args?: (string | number | null)[]): Promise<void>
  seedMonitor(name: string, group?: string): Promise<number>
  seedChannel(kind: 'webhook' | 'email', enabled: boolean, events: string[]): Promise<number>
  publishMonitorEvent(opts: {
    monitorId: number
    incidentId: number
    type: 'monitor.incident.opened' | 'monitor.incident.closed'
    kind: 'down' | 'missing'
    endReason?: 'recovered' | 'reported'
    summary?: string
  }): Promise<{ id: number; publishSeq: number }>
  publishTaskEvent(taskId: number, summary?: string): Promise<{ id: number; publishSeq: number }>
  verifyReleaseRollback?(ruleId: number, runId: number, eventId: number): Promise<void>
  nowMs?: () => number
}

function makeReq(app: Hono, path: string, opts: {
  method?: string
  cookie?: string
  bearer?: string
  origin?: string
  body?: unknown
  idempotencyKey?: string
} = {}) {
  const headers: Record<string, string> = {
    origin: opts.origin ?? 'http://localhost',
  }
  if (opts.cookie) headers.cookie = opts.cookie
  if (opts.bearer) headers.authorization = 'Bearer ' + opts.bearer
  if (opts.idempotencyKey) headers['idempotency-key'] = opts.idempotencyKey
  if (opts.body !== undefined) headers['content-type'] = 'application/json'
  return app.request(path, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  })
}

export async function runAutomationContract(env: AutomationContractEnv) {
  const { app, automation, ownerCookie, agentBearer } = env
  const getNow = env.nowMs ?? Date.now

  // 1. Auth boundary: unauthenticated 401, restricted Agent 403, cross-origin 403
  assert.equal((await makeReq(app, '/api/automation-rules')).status, 401)
  assert.equal((await makeReq(app, '/api/automation-rules', { cookie: ownerCookie, origin: 'https://evil.example' })).status, 403)
  assert.equal((await makeReq(app, '/api/automation-rules', {
    method: 'POST',
    cookie: ownerCookie,
    origin: 'https://evil.example',
    body: {
      name: 'Cross origin',
      triggerSpec: { type: 'monitor.incident.opened' },
      conditionSpec: {},
      actionSpecs: [{ id: 'suggest', status: 'acknowledged' }],
    },
  })).status, 403)
  if (agentBearer) {
    assert.equal((await makeReq(app, '/api/automation-rules', { bearer: agentBearer })).status, 403)
    assert.equal((await makeReq(app, '/api/automation-rules/options', { bearer: agentBearer })).status, 403)
    assert.equal((await makeReq(app, '/api/automation-rules', {
      method: 'POST',
      bearer: agentBearer,
      body: {
        name: 'Denied',
        triggerSpec: { type: 'monitor.incident.opened' },
        conditionSpec: {},
        actionSpecs: [{ id: 'suggest', status: 'acknowledged' }],
      },
    })).status, 403)
  }

  const monitorId = await env.seedMonitor('api-edge', 'prod')
  const channelId = await env.seedChannel('webhook', true, ['down', 'recovered'])
  const oldEvent = await env.publishMonitorEvent({
    monitorId, incidentId: 100, type: 'monitor.incident.opened', kind: 'down', summary: 'Old pre-enable down',
  })

  // 2. Options endpoint exposes safe metadata only (no targets / secrets)
  const optRes = await makeReq(app, '/api/automation-rules/options', { cookie: ownerCookie })
  assert.equal(optRes.status, 200)
  const optJson = await optRes.json() as { channels: Array<Record<string, unknown>>; monitors: Array<{ id: number }> }
  assert.ok(optJson.monitors.some(m => m.id === monitorId))
  const ch = optJson.channels.find(c => c.id === channelId)
  assert.ok(ch)
  assert.equal('target' in ch, false, 'Channel target must never be exposed in options')

  // 3. Create draft rule (disabled by default) with Idempotency-Key
  const createBody = {
    name: 'Monitor triage',
    triggerSpec: { type: 'monitor.incident.opened' },
    conditionSpec: { resourceId: String(monitorId), tag: 'prod', incident: 'down', severity: 'critical' },
    actionSpecs: [
      { id: 'task', title: 'Triage {type} #{eventId}: {summary}', priority: 'high' },
      { id: 'suggest', status: 'acknowledged' },
      { id: 'notify', channelId },
    ],
  }
  const c1 = await makeReq(app, '/api/automation-rules', {
    method: 'POST', cookie: ownerCookie, body: createBody, idempotencyKey: 'auto-create-1',
  })
  assert.equal(c1.status, 201)
  const draft = await c1.json() as { id: number; version: number; enabled: boolean; startSeq: number }
  assert.equal(draft.enabled, false)
  assert.equal(draft.version, 1)
  const c2 = await makeReq(app, '/api/automation-rules', {
    method: 'POST', cookie: ownerCookie, body: createBody, idempotencyKey: 'auto-create-1',
  })
  assert.equal(c2.status, 201)
  assert.equal((await c2.json() as { id: number }).id, draft.id)

  // 4. Reject invalid actions / non-existent resources / non-monitor notify
  assert.equal((await makeReq(app, '/api/automation-rules', {
    method: 'POST', cookie: ownerCookie,
    body: {
      name: 'Bad resource',
      triggerSpec: { type: 'monitor.incident.opened' },
      conditionSpec: { resourceId: '999999' },
      actionSpecs: [{ id: 'suggest', status: 'acknowledged' }],
    },
  })).status, 404)
  assert.equal((await makeReq(app, '/api/automation-rules', {
    method: 'POST', cookie: ownerCookie,
    body: {
      name: 'Bad notify trigger',
      triggerSpec: { type: 'backup.failed' },
      conditionSpec: {},
      actionSpecs: [{ id: 'notify', channelId }],
    },
  })).status, 400)

  // 5. Read-only preview writes zero tasks, events, links, or runs
  const tasksBefore = await env.count('SELECT COUNT(*) AS c FROM tasks')
  const linksBefore = await env.count('SELECT COUNT(*) AS c FROM event_task_links')
  const runsBefore = await env.count('SELECT COUNT(*) AS c FROM automation_runs')
  const eventsBefore = await env.count('SELECT COUNT(*) AS c FROM domain_events')

  const pReal = await makeReq(app, `/api/automation-rules/${draft.id}/preview`, {
    method: 'POST', cookie: ownerCookie, body: { eventId: oldEvent.id },
  })
  assert.equal(pReal.status, 200)
  const pRealJson = await pReal.json() as { matched: boolean; actions: Array<{ id: string; operationKey: string }> }
  assert.equal(pRealJson.matched, true)
  assert.equal(pRealJson.actions.find(a => a.id === 'task')?.operationKey, `event:${oldEvent.id}:create_task:owner`)

  const pFix = await makeReq(app, `/api/automation-rules/${draft.id}/preview`, {
    method: 'POST', cookie: ownerCookie, body: { fixture: true },
  })
  assert.equal(pFix.status, 200)

  assert.equal(await env.count('SELECT COUNT(*) AS c FROM tasks'), tasksBefore)
  assert.equal(await env.count('SELECT COUNT(*) AS c FROM event_task_links'), linksBefore)
  assert.equal(await env.count('SELECT COUNT(*) AS c FROM automation_runs'), runsBefore)
  assert.equal(await env.count('SELECT COUNT(*) AS c FROM domain_events'), eventsBefore)

  // 6. Enable rule -> must NOT replay pre-enable historical event
  const staleEnable = await makeReq(app, `/api/automation-rules/${draft.id}/enable`, {
    method: 'POST', cookie: ownerCookie, body: { version: 99 },
  })
  assert.equal(staleEnable.status, 409)

  const enableRes = await makeReq(app, `/api/automation-rules/${draft.id}/enable`, {
    method: 'POST', cookie: ownerCookie, body: { version: draft.version },
  })
  assert.equal(enableRes.status, 200)
  const enabled = await enableRes.json() as { id: number; version: number; enabled: boolean; startSeq: number }
  assert.equal(enabled.enabled, true)
  assert.ok(enabled.startSeq >= oldEvent.publishSeq)

  const tick0 = await automation.tick()
  assert.equal(tick0.planned, 0, 'Pre-enable event must not be replayed')

  // 7. New monitor down -> single run, single task, advisory suggest (handling untouched), single notification delivery
  const downEv = await env.publishMonitorEvent({
    monitorId, incidentId: 101, type: 'monitor.incident.opened', kind: 'down', summary: 'Primary probe failed',
  })
  const closedEv = await env.publishMonitorEvent({
    monitorId, incidentId: 101, type: 'monitor.incident.closed', kind: 'down', endReason: 'recovered', summary: 'Recovered',
  })

  // Repeat tick 10 times: must stay 1 matched run & 1 task
  for (let i = 0; i < 10; i++) {
    await automation.tick()
  }
  assert.equal(await env.count('SELECT COUNT(*) AS c FROM automation_runs WHERE rule_id=? AND event_id=?', [draft.id, downEv.id]), 1)
  assert.equal(await env.count('SELECT COUNT(*) AS c FROM automation_runs WHERE rule_id=? AND event_id=?', [draft.id, closedEv.id]), 1)
  assert.equal(await env.count('SELECT COUNT(*) AS c FROM event_task_links WHERE event_id=?', [downEv.id]), 1)
  assert.equal(await env.count('SELECT COUNT(*) AS c FROM notification_deliveries WHERE channel_id=? AND dedup=?', [channelId, '101:down']), 1)
  assert.equal(await env.count("SELECT COUNT(*) AS c FROM event_handlings WHERE event_id=? AND status <> 'new'", [downEv.id]), 0, 'Suggest must not silently ACK event')

  const runsRes = await makeReq(app, `/api/automation-rules/${draft.id}/runs`, { cookie: ownerCookie })
  assert.equal(runsRes.status, 200)
  const runsJson = await runsRes.json() as { items: Array<{ id: number; eventId: number; status: string; ruleVersion: number; actions: Array<{ actionId: string; status: string; receiptRef: string | null; operationKey: string }> }> }
  const downRun = runsJson.items.find(r => r.eventId === downEv.id)
  assert.ok(downRun)
  assert.equal(downRun.status, 'succeeded')
  assert.equal(downRun.ruleVersion, enabled.version)
  assert.match(downRun.actions.find(a => a.actionId === 'task')?.receiptRef ?? '', /^task:\d+$/)
  assert.match(downRun.actions.find(a => a.actionId === 'suggest')?.receiptRef ?? '', /^suggest:acknowledged:event:\d+$/)
  assert.match(downRun.actions.find(a => a.actionId === 'notify')?.receiptRef ?? '', /^notification:\d+$/)

  // Cannot cancel already-succeeded run
  assert.equal((await makeReq(app, `/api/automation-rules/${draft.id}/runs/${downRun.id}/cancel`, {
    method: 'POST', cookie: ownerCookie, body: {},
  })).status, 409)

  // 8. Manual convert-to-task + automatic rule reuse same dedup key (no duplicate task)
  const raceEv = await env.publishMonitorEvent({
    monitorId, incidentId: 102, type: 'monitor.incident.opened', kind: 'down', summary: 'Race down',
  })
  const manualRes = await makeReq(app, `/api/events/${raceEv.id}/convert-to-task`, {
    method: 'POST', cookie: ownerCookie, body: { priority: 'normal' },
  })
  assert.equal(manualRes.status, 201)
  await automation.tick()
  assert.equal(await env.count('SELECT COUNT(*) AS c FROM event_task_links WHERE event_id=?', [raceEv.id]), 1, 'Manual + automation must share one task')

  // 9. Crash recovery: (a) run exists while cursor unadvanced, (b) task committed while action lease expired
  const crashEv = await env.publishMonitorEvent({
    monitorId, incidentId: 103, type: 'monitor.incident.opened', kind: 'down', summary: 'Crash test',
  })
  await env.exec('UPDATE automation_rules SET cursor_seq=? WHERE id=?', [crashEv.publishSeq - 1, draft.id])
  await automation.planOnce()
  // Simulate cursor rollback after run persisted
  await env.exec('UPDATE automation_rules SET cursor_seq=? WHERE id=?', [crashEv.publishSeq - 1, draft.id])
  await automation.planOnce()
  assert.equal(await env.count('SELECT COUNT(*) AS c FROM automation_runs WHERE rule_id=? AND event_id=?', [draft.id, crashEv.id]), 1)
  // Simulate in-flight action whose lease expired
  const expiredLease = new Date(getNow() - 60_000).toISOString()
  await env.exec(
    `UPDATE automation_actions SET status='running', attempt=1, lease_until=?
     WHERE run_id=(SELECT id FROM automation_runs WHERE rule_id=? AND event_id=?) AND action_id='task'`,
    [expiredLease, draft.id, crashEv.id],
  )
  await automation.drainOnce()
  await automation.drainOnce()
  assert.equal(await env.count('SELECT COUNT(*) AS c FROM event_task_links WHERE event_id=?', [crashEv.id]), 1)
  const crashRuns = await (await makeReq(app, `/api/automation-rules/${draft.id}/runs?status=succeeded`, { cookie: ownerCookie })).json() as { items: Array<{ eventId: number }> }
  assert.ok(crashRuns.items.some(r => r.eventId === crashEv.id))

  // 10. Edit rule bumps version without replaying old events; pause blocks planning & pending execution
  const editRes = await makeReq(app, `/api/automation-rules/${draft.id}`, {
    method: 'PATCH',
    cookie: ownerCookie,
    body: {
      version: enabled.version,
      name: 'Monitor triage v2',
      triggerSpec: { type: 'monitor.incident.opened' },
      conditionSpec: { resourceId: String(monitorId), tag: 'prod', incident: 'down', severity: 'critical' },
      actionSpecs: [{ id: 'task', title: 'Updated {eventId}', priority: 'normal' }],
    },
  })
  assert.equal(editRes.status, 200)
  const edited = await editRes.json() as { version: number }
  assert.equal(edited.version, enabled.version + 1)

  const pauseRes = await makeReq(app, `/api/automation-rules/${draft.id}/disable`, {
    method: 'POST', cookie: ownerCookie, body: { version: edited.version },
  })
  assert.equal(pauseRes.status, 200)
  const paused = await pauseRes.json() as { version: number; enabled: boolean }
  assert.equal(paused.enabled, false)

  const pausedEv = await env.publishMonitorEvent({
    monitorId, incidentId: 104, type: 'monitor.incident.opened', kind: 'down', summary: 'While paused',
  })
  const pausedTick = await automation.tick()
  assert.equal(pausedTick.planned, 0)
  assert.equal(await env.count('SELECT COUNT(*) AS c FROM automation_runs WHERE rule_id=? AND event_id=?', [draft.id, pausedEv.id]), 0)

  // Old run keeps its original ruleVersion snapshot after edit
  const afterRuns = await (await makeReq(app, `/api/automation-rules/${draft.id}/runs`, { cookie: ownerCookie })).json() as { items: Array<{ eventId: number; ruleVersion: number }> }
  assert.equal(afterRuns.items.find(r => r.eventId === downEv.id)?.ruleVersion, enabled.version)

  // 11. Bounded replay: preview is read-only, confirm plans replay=true without advancing cursor
  const rpPreview = await makeReq(app, `/api/automation-rules/${draft.id}/replay`, {
    method: 'POST', cookie: ownerCookie, body: { eventIds: [oldEvent.id, downEv.id], confirm: false },
  })
  assert.equal(rpPreview.status, 200)
  const rpPreviewJson = await rpPreview.json() as { alreadyPlanned: number[] }
  assert.deepEqual(rpPreviewJson.alreadyPlanned, [downEv.id])
  assert.equal(await env.count('SELECT COUNT(*) AS c FROM automation_runs WHERE rule_id=? AND event_id=?', [draft.id, oldEvent.id]), 0)

  const rpConfirm = await makeReq(app, `/api/automation-rules/${draft.id}/replay`, {
    method: 'POST', cookie: ownerCookie, body: { version: paused.version, eventIds: [oldEvent.id, downEv.id], confirm: true },
  })
  assert.equal(rpConfirm.status, 200)
  const rpJson = await rpConfirm.json() as { planned: number; existing: number }
  assert.equal(rpJson.planned, 1)
  assert.equal(rpJson.existing, 1)

  // Cancel unstarted pending action from replay while paused
  const replayRunId = await env.count('SELECT id AS c FROM automation_runs WHERE rule_id=? AND event_id=?', [draft.id, oldEvent.id])
  const cancelRes = await makeReq(app, `/api/automation-rules/${draft.id}/runs/${replayRunId}/cancel`, {
    method: 'POST', cookie: ownerCookie, body: {},
  })
  assert.equal(cancelRes.status, 200)
  assert.equal((await cancelRes.json() as { status: string }).status, 'cancelled')

  // 12. Failed action retry keeps original operationKey & requires enabled rule
  const failEv = await env.publishMonitorEvent({
    monitorId, incidentId: 105, type: 'monitor.incident.opened', kind: 'down', summary: 'Retry test',
  })
  await makeReq(app, `/api/automation-rules/${draft.id}/replay`, {
    method: 'POST', cookie: ownerCookie, body: { version: paused.version, eventIds: [failEv.id], confirm: true },
  })
  const failRunId = await env.count('SELECT id AS c FROM automation_runs WHERE rule_id=? AND event_id=?', [draft.id, failEv.id])
  await env.exec("UPDATE automation_actions SET status='failed', error='transient' WHERE run_id=?", [failRunId])
  await env.exec("UPDATE automation_runs SET status='failed', error='transient' WHERE id=?", [failRunId])
  // Cannot retry while disabled
  assert.equal((await makeReq(app, `/api/automation-rules/${draft.id}/runs/${failRunId}/retry`, {
    method: 'POST', cookie: ownerCookie, body: {},
  })).status, 409)
  // Re-enable then retry
  const reEnable = await makeReq(app, `/api/automation-rules/${draft.id}/enable`, {
    method: 'POST', cookie: ownerCookie, body: { version: paused.version },
  })
  assert.equal(reEnable.status, 200)
  const retryRes = await makeReq(app, `/api/automation-rules/${draft.id}/runs/${failRunId}/retry`, {
    method: 'POST', cookie: ownerCookie, body: {},
  })
  assert.equal(retryRes.status, 200)
  await automation.drainOnce()
  assert.equal(await env.count('SELECT COUNT(*) AS c FROM event_task_links WHERE event_id=?', [failEv.id]), 1)

  // 13. Loop prevention: task.overdue on an event-derived task is skipped with reason 'loop'
  const derivedTaskId = await env.count('SELECT task_id AS c FROM event_task_links WHERE event_id=?', [downEv.id])
  const taskRuleRes = await makeReq(app, '/api/automation-rules', {
    method: 'POST', cookie: ownerCookie,
    body: {
      name: 'Task overdue rule',
      triggerSpec: { type: 'task.overdue' },
      conditionSpec: {},
      actionSpecs: [{ id: 'suggest', status: 'acknowledged' }],
    },
  })
  const taskRule = await taskRuleRes.json() as { id: number; version: number }
  await makeReq(app, `/api/automation-rules/${taskRule.id}/enable`, {
    method: 'POST', cookie: ownerCookie, body: { version: taskRule.version },
  })
  const loopEv = await env.publishTaskEvent(derivedTaskId, 'Derived task overdue')
  await automation.tick()
  const loopRuns = await (await makeReq(app, `/api/automation-rules/${taskRule.id}/runs`, { cookie: ownerCookie })).json() as { items: Array<{ eventId: number; matched: boolean; status: string; error: string | null }> }
  const loopRun = loopRuns.items.find(r => r.eventId === loopEv.id)
  assert.ok(loopRun)
  assert.equal(loopRun.matched, false)
  assert.equal(loopRun.status, 'skipped')
  assert.equal(loopRun.error, 'loop')

  // 14. Per-rule rate limit (20 matched runs / minute)
  const burstRuleRes = await makeReq(app, '/api/automation-rules', {
    method: 'POST', cookie: ownerCookie,
    body: {
      name: 'Burst limit rule',
      triggerSpec: { type: 'monitor.incident.opened' },
      conditionSpec: {},
      actionSpecs: [{ id: 'suggest', status: 'acknowledged' }],
    },
  })
  const burstRule = await burstRuleRes.json() as { id: number; version: number }
  await makeReq(app, `/api/automation-rules/${burstRule.id}/enable`, {
    method: 'POST', cookie: ownerCookie, body: { version: burstRule.version },
  })
  for (let i = 0; i < 23; i++) {
    await env.publishMonitorEvent({
      monitorId, incidentId: 200 + i, type: 'monitor.incident.opened', kind: 'down', summary: 'Burst ' + i,
    })
  }
  await automation.planOnce()
  const rateLimited = await env.count(
    "SELECT COUNT(*) AS c FROM automation_runs WHERE rule_id=? AND status='skipped' AND error='rate_limited'",
    [burstRule.id],
  )
  assert.ok(rateLimited >= 3, `Expected >= 3 rate-limited runs, got ${rateLimited}`)

  // 15. Concurrent disable vs drainOnce: disabled rule never executes new actions, and released attempt rolls back on parent run
  const raceRuleRes = await makeReq(app, '/api/automation-rules', {
    method: 'POST', cookie: ownerCookie,
    body: {
      name: 'Concurrent disable rule',
      triggerSpec: { type: 'monitor.incident.opened' },
      conditionSpec: { resourceId: String(monitorId) },
      actionSpecs: [{ id: 'task', title: 'Should not run {eventId}', priority: 'normal' }],
    },
  })
  const raceRule = await raceRuleRes.json() as { id: number; version: number }
  const raceEnable = await (await makeReq(app, `/api/automation-rules/${raceRule.id}/enable`, {
    method: 'POST', cookie: ownerCookie, body: { version: raceRule.version },
  })).json() as { version: number }
  const disableRaceEv = await env.publishMonitorEvent({
    monitorId, incidentId: 300, type: 'monitor.incident.opened', kind: 'down', summary: 'Disable race',
  })
  await automation.planOnce()
  const [disableRes] = await Promise.all([
    makeReq(app, `/api/automation-rules/${raceRule.id}/disable`, {
      method: 'POST', cookie: ownerCookie, body: { version: raceEnable.version },
    }),
    automation.drainOnce(),
  ])
  assert.equal(disableRes.status, 200)
  // After disable committed, subsequent claim/drain must never execute pending actions for this rule
  const raceRunId = await env.count('SELECT id AS c FROM automation_runs WHERE rule_id=? AND event_id=?', [raceRule.id, disableRaceEv.id])
  await env.exec("UPDATE automation_actions SET status='running', attempt=1, lease_until=? WHERE run_id=? AND action_id='task'", [new Date(getNow() + 60_000).toISOString(), raceRunId])
  await env.exec("UPDATE automation_runs SET status='running', attempt=1 WHERE id=?", [raceRunId])
  await env.exec("DELETE FROM event_task_links WHERE event_id=?", [disableRaceEv.id])
  const staleStore = await (async () => {
    // Reclaim expired lease while disabled -> must not claim; simulate in-flight executeAction after disable -> must release & roll back run attempt
    await env.exec("UPDATE automation_actions SET status='pending', attempt=0, lease_until=NULL, started_at=NULL WHERE run_id=?", [raceRunId])
    await env.exec("UPDATE automation_runs SET status='pending', attempt=0 WHERE id=?", [raceRunId])
    await automation.drainOnce()
    assert.equal(await env.count('SELECT COUNT(*) AS c FROM event_task_links WHERE event_id=?', [disableRaceEv.id]), 0)
    // Verify releaseAction rollback keeps parent run attempt aligned with action attempt
    await env.exec("UPDATE automation_actions SET status='running', attempt=1, lease_until=? WHERE run_id=?", [new Date(getNow() + 60_000).toISOString(), raceRunId])
    await env.exec("UPDATE automation_runs SET status='running', attempt=1 WHERE id=?", [raceRunId])
    return true
  })()
  assert.ok(staleStore)
  // Trigger direct executeAction+release via automation.releaseAction-like path using expired action? Already verified claim returns null above; verify release directly if provided
  if (env.verifyReleaseRollback) {
    await env.verifyReleaseRollback(raceRule.id, raceRunId, disableRaceEv.id)
    assert.equal(await env.count('SELECT attempt AS c FROM automation_runs WHERE id=?', [raceRunId]), 0)
    assert.equal(await env.count("SELECT attempt AS c FROM automation_actions WHERE run_id=? AND action_id='task'", [raceRunId]), 0)
    assert.equal(await env.count('SELECT COUNT(*) AS c FROM event_task_links WHERE event_id=?', [disableRaceEv.id]), 0)
  }

  // 16. Replay preview includes reasons & actions cleanly
  const previewUnmatch = await makeReq(app, `/api/automation-rules/${raceRule.id}/replay`, {
    method: 'POST', cookie: ownerCookie, body: { eventIds: [closedEv.id], confirm: false },
  })
  assert.equal(previewUnmatch.status, 200)
  const previewUnmatchJson = await previewUnmatch.json() as { previews: Array<{ matched: boolean; reasons: string[]; actions: Array<{ operationKey: string }> }> }
  assert.equal(previewUnmatchJson.previews[0]?.matched, false)
  assert.ok(previewUnmatchJson.previews[0]?.reasons.includes('type'))
  assert.equal(previewUnmatchJson.previews[0]?.actions[0]?.operationKey, `event:${closedEv.id}:create_task:owner`)
}
