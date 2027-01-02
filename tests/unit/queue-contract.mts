import assert from 'node:assert/strict'
import type { Hono } from 'hono'
import { redactLogText, redactSecrets } from '../../server/secrets/crypto.js'

export type QueueExpireFn = () => Promise<{ expired: number; requeued: number; unknown: number }>
export type QueueSqlFn = (sql: string) => Promise<readonly Record<string, unknown>[]>

export async function runQueueContract(opts: {
  app: Hono
  sql: QueueSqlFn
  expireDue: QueueExpireFn
  pg?: boolean
}) {
  const { app, sql, expireDue, pg = false } = opts
  let cookie = ''

  const req = (path: string, token = '', payload?: unknown, key = '', method = payload !== undefined ? 'POST' : 'GET') =>
    app.request('/api/' + path, {
      method,
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        'Content-Type': 'application/json',
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(key ? { 'Idempotency-Key': key } : {}),
      },
      body: payload !== undefined ? JSON.stringify(payload) : undefined,
    })

  async function send(status: number, ...args: Parameters<typeof req>) {
    const res = await req(...args)
    const text = await res.clone().text()
    assert.equal(res.status, status, `${args[0]} expected ${status} got ${res.status}: ${text}`)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    const data = JSON.parse(text) as any
    if (status >= 400) {
      assert.ok(data.code && data.message && data.error === data.message)
      assert.equal(data.requestId, res.headers.get('x-request-id'))
    }
    return data
  }

  // Auth setup
  const setup = await req('auth/setup', '', { password: 'queue-test-pass-123' })
  assert.equal(setup.status, 200)
  cookie = setup.headers.get('set-cookie')!.split(';')[0]

  // Owner-only endpoints refuse unauthenticated and Agent Bearer
  const fullScopes = ['tasks:read', 'tasks:write', 'queue:claim', 'queue:report', 'notes:read', 'notes:write', 'events:read']
  const agentA = await send(201, 'auth/agents', '', {
    name: 'worker-a', scopes: fullScopes, expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  })
  const agentB = await send(201, 'auth/agents', '', {
    name: 'worker-b', scopes: fullScopes, expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  })
  const legacyAgent = await send(201, 'auth/agents', '', {
    name: 'legacy', scopes: ['tasks:read', 'tasks:write'], expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  })

  // Scope dependency enforcement: queue:* requires tasks:read + tasks:write
  await send(400, 'auth/agents', '', {
    name: 'bad-claim', scopes: ['queue:claim'], expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  })
  await send(400, 'auth/agents', '', {
    name: 'bad-report', scopes: ['tasks:read', 'queue:report'], expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  })

  // Legacy token without queue scope gets 403
  await send(403, 'agent/queue/available', legacyAgent.token)
  await send(403, 'agent/queue/claim', legacyAgent.token, { workerId: 'legacy-w' }, 'leg-1')

  // Owner creates 3 tasks (task 1 prerequisite, task 2 blocked by task 1, task 3 manual non-queue task)
  const task1 = await send(201, 'tasks', '', {
    title: 'Queue Task 1', assigneeKind: 'agent', assigneeId: agentA.id,
    queueEnabled: true, queuePolicy: 'manual_only', queueLeaseTtlS: 60, queueMaxAttempts: 2,
  })
  const task2 = await send(201, 'tasks', '', {
    title: 'Queue Task 2 (blocked)', assigneeKind: 'agent', assigneeId: agentA.id,
    dependsOnTaskId: task1.id, queueEnabled: true, queuePolicy: 'safe_readonly', queueAutoRetry: true,
    queueLeaseTtlS: 60, queueMaxAttempts: 2,
  })
  const manualTask = await send(201, 'tasks', '', {
    title: 'Manual Agent Task', assigneeKind: 'agent', assigneeId: agentA.id,
  })
  assert.equal(task1.queueEnabled ?? true, true)

  // Ordinary manual task unaffected
  await send(200, `agent/tasks/${manualTask.id}`, agentA.token, { version: 1, status: 'doing' }, 'man-start', 'PATCH')
  await send(200, `agent/tasks/${manualTask.id}/submit`, agentA.token, { version: 2, summary: 'manual ok' }, 'man-sub')

  // Owner-only endpoints refuse Agent Bearer
  await send(403, `tasks/${task1.id}/attempts`, agentA.token)
  await send(403, `tasks/${task1.id}/attempts/release`, agentA.token, { version: 1 })

  // Agent B cannot see or claim Agent A's tasks
  const bAvail = await send(200, 'agent/queue/available', agentB.token)
  assert.equal(bAvail.items.length, 0)
  await send(404, 'agent/queue/claim', agentB.token, { taskId: task1.id, workerId: 'b-w1' }, 'b-steal-1')

  // Agent A sees ONLY task1 (task2 is blocked, manualTask has queueEnabled=false)
  const aAvail = await send(200, 'agent/queue/available', agentA.token)
  assert.deepEqual(aAvail.items.map((x: any) => x.id), [task1.id])
  await send(409, 'agent/queue/claim', agentA.token, { taskId: task2.id, workerId: 'a-w1' }, 'a-blocked-1')

  // Concurrent claim by 2 workers using same identity: exactly ONE succeeds
  const [c1, c2] = await Promise.all([
    req('agent/queue/claim', agentA.token, { taskId: task1.id, workerId: 'a-w1', operationId: 'op-task-1' }, 'a-race-1'),
    req('agent/queue/claim', agentA.token, { taskId: task1.id, workerId: 'a-w2', operationId: 'op-task-1' }, 'a-race-2'),
  ])
  const raceStatuses = [c1.status, c2.status].sort()
  assert.deepEqual(raceStatuses, [200, 409])
  const winnerRes = c1.status === 200 ? c1 : c2
  const winnerKey = c1.status === 200 ? 'a-race-1' : 'a-race-2'
  const winner = await winnerRes.json() as any
  assert.match(winner.leaseProof, /^pfl_[\w-]{43}$/)
  assert.equal(winner.fencingEpoch, 1)
  assert.equal(winner.attemptNo, 1)
  assert.equal(winner.operationId, 'op-task-1')

  // Log redaction strips leaseProof
  assert.ok(!redactSecrets(winner.leaseProof).includes(winner.leaseProof))
  assert.ok(!redactLogText(`leaseProof=${winner.leaseProof}`).includes(winner.leaseProof))

  // Replay claim with same key returns original receipt WITHOUT plaintext leaseProof and WITHOUT renewing lease
  const replayedClaim = await send(200, 'agent/queue/claim', agentA.token, {
    taskId: task1.id, workerId: winnerRes === c1 ? 'a-w1' : 'a-w2', operationId: 'op-task-1',
  }, winnerKey)
  assert.equal(replayedClaim.replayed, true)
  assert.equal(replayedClaim.leaseProof, undefined)
  assert.equal(replayedClaim.proofAvailable, false)
  assert.equal(replayedClaim.leaseUntil, winner.leaseUntil)

  // Key reuse with different input -> 409
  await send(409, 'agent/queue/claim', agentA.token, { taskId: task1.id, workerId: 'other-w', operationId: 'op-task-1' }, winnerKey)

  // operation_status returns committed without plaintext leaseProof
  const opStatus = await send(200, 'agent/operation', agentA.token, undefined, winnerKey)
  assert.equal(opStatus.state, 'committed')
  assert.equal(opStatus.action, 'queue_claim')
  assert.equal(opStatus.attemptId, winner.attemptId)
  assert.equal(opStatus.attemptState, 'leased')
  assert.equal(opStatus.leaseProof, undefined)

  // Raw hash is NEVER exposed on GET attempt
  const attemptDetail = await send(200, `agent/queue/attempts/${winner.attemptId}`, agentA.token)
  assert.equal('lease_id_hash' in attemptDetail, false)
  assert.equal('leaseIdHash' in attemptDetail, false)
  assert.equal('leaseProof' in attemptDetail, false)
  // Agent B cannot read Agent A's attempt
  await send(404, `agent/queue/attempts/${winner.attemptId}`, agentB.token)

  // Ordinary /api/agent/tasks/:id write/submit MUST be rejected with 409 while lease is active
  const ordPatch = await send(409, `agent/tasks/${task1.id}`, agentA.token, { version: winner.taskVersion, status: 'doing' }, 'ord-p1', 'PATCH')
  assert.equal(ordPatch.code, 'lease_required')
  const ordSub = await send(409, `agent/tasks/${task1.id}/submit`, agentA.token, { version: winner.taskVersion, summary: 'bypass' }, 'ord-s1')
  assert.equal(ordSub.code, 'lease_required')

  // Heartbeat rejects plaintext tokens in progress/checkpoint
  await send(400, `agent/queue/attempts/${winner.attemptId}/heartbeat`, agentA.token, {
    fencingEpoch: winner.fencingEpoch, leaseProof: winner.leaseProof, version: winner.version,
    checkpointRef: `bad-${winner.leaseProof}`,
  }, 'hb-bad-secret')

  // Valid heartbeat updates progress/checkpoint without bumping taskVersion
  const hb = await send(200, `agent/queue/attempts/${winner.attemptId}/heartbeat`, agentA.token, {
    fencingEpoch: winner.fencingEpoch, leaseProof: winner.leaseProof, version: winner.version,
    taskVersion: winner.taskVersion, progress: 'step 1 complete', checkpointRef: 'ckpt:s1', externalRunId: 'run-001',
  }, 'hb-1')
  assert.equal(hb.state, 'running')
  assert.equal(hb.version, 2)
  assert.equal(hb.taskVersion, winner.taskVersion)

  // Simulate lease expiry directly in DB clock past
  const pastIso = '2020-01-01T00:00:00.000Z'
  await sql(`UPDATE queue_attempts SET lease_until='${pastIso}' WHERE id=${winner.attemptId}`)

  // Late heartbeat on expired lease is rejected (does NOT renew!)
  const lateHb = await send(409, `agent/queue/attempts/${winner.attemptId}/heartbeat`, agentA.token, {
    fencingEpoch: winner.fencingEpoch, leaseProof: winner.leaseProof, version: hb.version,
    progress: 'too late',
  }, 'hb-late')
  assert.equal(lateHb.code, 'lease_expired')

  // Expiry scanner marks manual_only attempt expired -> task queue_state='unknown' (no auto-requeue!)
  const exp1 = await expireDue()
  assert.equal(exp1.expired, 1)
  assert.equal(exp1.unknown, 1)
  assert.equal(exp1.requeued, 0)

  const attemptsAfterExp = await send(200, `tasks/${task1.id}/attempts`)
  assert.equal(attemptsAfterExp.queueState, 'unknown')
  assert.equal(attemptsAfterExp.externalExecutionStopGuaranteed, false)
  assert.equal(attemptsAfterExp.activeAttempt, null)
  assert.equal(attemptsAfterExp.attempts[0].state, 'expired')
  const expired = (await send(200, 'events?type=task.queue.expired')).items[0]
  assert.equal(expired.sourceTask.recovery, 'pending')
  const eventPath = `events/${expired.id}`

  // Worker cannot claim unknown task until owner explicitly retries/releases
  await send(409, 'agent/queue/claim', agentA.token, { taskId: task1.id, workerId: 'a-w3' }, 'a-unknown-claim')

  // Owner retries task1 -> returns to queued, preserves operationId & history
  const retried = await send(200, `tasks/${task1.id}/attempts/retry`, '', {
    version: attemptsAfterExp.taskVersion, reason: 'owner verified external state clean',
  })
  assert.equal(retried.queueState, 'queued')

  // New attempt gets epoch > old epoch; old attempt A write is rejected!
  const second = await send(200, 'agent/queue/claim', agentA.token, { taskId: task1.id, workerId: 'a-w4' }, 'a-claim-2')
  assert.equal(second.attemptNo, 2)
  assert.equal((await send(200, eventPath)).sourceTask.executionStage, 'claimed')
  assert.ok(second.fencingEpoch > winner.fencingEpoch)
  assert.equal(second.operationId, 'op-task-1')

  await send(409, `agent/queue/attempts/${winner.attemptId}/submit`, agentA.token, {
    fencingEpoch: winner.fencingEpoch, leaseProof: winner.leaseProof, version: hb.version,
    taskVersion: second.taskVersion, summary: 'stale submit',
  }, 'stale-sub')

  // Invalid/non-existent resultNoteId rejected on submit (#22/#24 protection)
  await send(404, `agent/queue/attempts/${second.attemptId}/submit`, agentA.token, {
    fencingEpoch: second.fencingEpoch, leaseProof: second.leaseProof, version: second.version,
    taskVersion: second.taskVersion, resultNoteId: 999999,
  }, 'bad-note-sub')

  // Create saved note and submit cleanly via queue (verify summary redacts plaintext credentials)
  const resultNote = await send(201, 'agent/notes', agentA.token, { content: 'verified queue deliverable' }, 'res-note-1')
  const submitted = await send(200, `agent/queue/attempts/${second.attemptId}/submit`, agentA.token, {
    fencingEpoch: second.fencingEpoch, leaseProof: second.leaseProof, version: second.version,
    taskVersion: second.taskVersion,
    summary: `all checks passed ${second.leaseProof} ${agentA.token} token=topsecret`,
    resultNoteId: resultNote.id,
  }, 'sub-2')
  assert.equal(submitted.status, 'in_review')
  assert.equal(submitted.state, 'submitted')
  assert.equal((await send(200, eventPath)).sourceTask.executionState, 'awaiting_review')
  assert.deepEqual((await send(200, 'events?recovery=recovered_unconfirmed')).items, [])
  const task1AfterSub = await send(200, `tasks/${task1.id}`)
  assert.ok(!String(task1AfterSub.deliverySummary).includes(second.leaseProof), 'deliverySummary must redact leaseProof')
  assert.ok(!String(task1AfterSub.deliverySummary).includes(agentA.token), 'deliverySummary must redact agent token')
  assert.ok(!String(task1AfterSub.deliverySummary).includes('topsecret'), 'deliverySummary must redact token= value')
  assert.ok(String(task1AfterSub.deliverySummary).includes('[redacted]'), 'deliverySummary should show redacted marker')

  // Agent cannot self-approve
  await send(403, `agent/tasks/${task1.id}/approve`, agentA.token, { version: submitted.taskVersion })

  // Owner approves task1 -> done, which unblocks task2!
  const approved = await send(200, `tasks/${task1.id}/approve`, '', { version: submitted.taskVersion })
  assert.equal(approved.status, 'done')

  // Task2 (safe_readonly + queueAutoRetry=true + maxAttempts=2) is now claimable!
  const aAvail2 = await send(200, 'agent/queue/available', agentA.token)
  assert.deepEqual(aAvail2.items.map((x: any) => x.id), [task2.id])

  const t2c1 = await send(200, 'agent/queue/claim', agentA.token, { taskId: task2.id, workerId: 'ro-w1' }, 't2-c1')
  await sql(`UPDATE queue_attempts SET lease_until='${pastIso}' WHERE id=${t2c1.attemptId}`)
  const exp2 = await expireDue()
  assert.equal(exp2.expired, 1)
  assert.equal(exp2.requeued, 1)

  // Attempt 2 claimed, expires -> hits maxAttempts=2 -> becomes unknown (bounded!)
  const t2c2 = await send(200, 'agent/queue/claim', agentA.token, { taskId: task2.id, workerId: 'ro-w2' }, 't2-c2')
  assert.equal(t2c2.attemptNo, 2)
  await sql(`UPDATE queue_attempts SET lease_until='${pastIso}' WHERE id=${t2c2.attemptId}`)
  const exp3 = await expireDue()
  assert.equal(exp3.expired, 1)
  assert.equal(exp3.unknown, 1)

  // 同为过期告警，验收完成和仍待恢复必须在分页前区分。只读查询不能产生处置或审计。
  const snapshot = async () => ({
    tasks: await sql('SELECT id,version FROM tasks ORDER BY id'),
    history: await sql('SELECT * FROM task_activities ORDER BY id'),
    events: await sql('SELECT * FROM domain_events ORDER BY id'),
    handling: await sql('SELECT * FROM event_handlings ORDER BY event_id'),
    audit: await sql('SELECT COUNT(*) AS n FROM agent_audit'),
  })
  const before = await snapshot()
  const filter = 'events?source=task&type=task.queue.expired&severity=warning&handlingStatus=new&limit=1&recovery='
  const recovered = await send(200, filter + 'recovered_unconfirmed')
  const detail = await send(200, eventPath)
  assert.deepEqual(recovered.items, [{ ...expired, sourceTask: detail.sourceTask }])
  assert.equal(recovered.nextCursor, null)
  assert.equal(detail.sourceTask.status, 'done')
  assert.equal(detail.sourceTask.executionState, 'closed')
  assert.equal(detail.sourceTask.recovery, 'recovered')
  assert.deepEqual(detail.handling, expired.handling)
  assert.deepEqual(detail.linkedTasks, [])
  assert.deepEqual(detail.laterEvents.map((e: any) => e.type), ['task.queue.claimed', 'task.queue.submitted'])
  for (const event of detail.laterEvents) {
    assert.equal(event.attemptNo, 2)
    assert.equal(event.attemptId, second.attemptId)
    assert.equal((await send(200, 'events/' + event.id)).type, event.type)
    assert.ok(!('resultNoteId' in event))
  }
  const pending = await send(200, filter + 'pending')
  assert.equal(pending.items[0].payload.attemptId, t2c2.attemptId)
  assert.equal(pending.items[0].sourceTask.recovery, 'pending')
  assert.ok(pending.nextCursor)
  const older = await send(200, filter + 'pending&cursor=' + pending.nextCursor)
  assert.equal(older.items[0].payload.attemptId, t2c1.attemptId)
  assert.equal(older.nextCursor, null)
  const active = await send(200, 'events/' + older.items[0].id)
  assert.equal(active.sourceTask.executionState, 'recovery')
  assert.deepEqual(active.laterEvents.map((e: any) => e.type), ['task.queue.claimed', 'task.queue.expired'])
  await send(400, 'events?recovery=typo')
  assert.deepEqual(await snapshot(), before)

  assert.deepEqual((await send(200, 'agent/' + eventPath, agentA.token)).laterEvents, detail.laterEvents)
  await send(404, 'agent/' + eventPath, agentB.token)
  assert.deepEqual((await send(200, 'agent/' + filter + 'recovered_unconfirmed', agentB.token)).items, [])
  const convert = eventPath + '/convert-to-task'
  const created = await send(201, convert, '', {}, 'recover-once')
  assert.equal(created.deduplicated, false)
  assert.equal((await send(201, convert, '', {}, 'recover-once')).replayed, true)
  assert.equal((await send(201, convert, '', {}, 'recover-twice')).task.id, created.task.id)
  const linked = await send(200, eventPath)
  assert.deepEqual(linked.linkedTasks.map((x: any) => x.taskId), [created.task.id])
  assert.deepEqual(linked.handling, expired.handling)
  await send(200, eventPath + '/handling', '', { version: expired.handling.version, status: 'acknowledged' })
  assert.deepEqual((await send(200, 'events?recovery=recovered_unconfirmed')).items, [])
  assert.equal((await send(200, eventPath)).sourceTask.recovery, 'recovered')

  // Verify owner reassign immediately cancels active lease & fences old worker
  const task3 = await send(201, 'tasks', '', {
    title: 'Reassign Test', assigneeKind: 'agent', assigneeId: agentA.id, queueEnabled: true,
  })
  const t3c = await send(200, 'agent/queue/claim', agentA.token, { taskId: task3.id, workerId: 'w-old' }, 't3-c1')
  await send(200, `tasks/${task3.id}`, '', { version: t3c.taskVersion, assigneeKind: 'agent', assigneeId: agentB.id }, '', 'PATCH')
  await send(409, `agent/queue/attempts/${t3c.attemptId}/heartbeat`, agentA.token, {
    fencingEpoch: t3c.fencingEpoch, leaseProof: t3c.leaseProof, version: t3c.version, progress: 'stale after reassign',
  }, 't3-stale-hb')

  // Verify adding unfinished dependency immediately cancels active lease & fences old worker
  const depTask = await send(201, 'tasks', '', { title: 'New Blocker' })
  const t3c2 = await send(200, 'agent/queue/claim', agentB.token, { taskId: task3.id, workerId: 'w-b' }, 't3-c2')
  await send(200, `tasks/${task3.id}/dependencies`, '', { version: t3c2.taskVersion, dependsOnTaskId: depTask.id })
  await send(409, `agent/queue/attempts/${t3c2.attemptId}/heartbeat`, agentB.token, {
    fencingEpoch: t3c2.fencingEpoch, leaseProof: t3c2.leaseProof, version: t3c2.version, progress: 'stale after dep',
  }, 't3-stale-dep')

  // Verify revoking token immediately rejects writes
  const task4 = await send(201, 'tasks', '', {
    title: 'Revoke Test', assigneeKind: 'agent', assigneeId: agentB.id, queueEnabled: true,
  })
  const t4c = await send(200, 'agent/queue/claim', agentB.token, { taskId: task4.id, workerId: 'w-b-rev' }, 't4-c1')
  await send(200, `auth/agents/${agentB.id}/revoke`, '', {})
  await send(401, `agent/queue/attempts/${t4c.attemptId}/heartbeat`, agentB.token, {
    fencingEpoch: t4c.fencingEpoch, leaseProof: t4c.leaseProof, version: t4c.version, progress: 'after revoke',
  }, 't4-rev-hb')

  // Verify queue domain events were emitted
  const eventsRes = await send(200, 'events?source=task&limit=50')
  const types = new Set(eventsRes.items.map((e: any) => e.type))
  assert.ok(types.has('task.queue.claimed'), 'expected task.queue.claimed event')
  assert.ok(types.has('task.queue.expired'), 'expected task.queue.expired event')
  assert.ok(types.has('task.queue.submitted'), 'expected task.queue.submitted event')

  // Verify composite keyset pagination on GET /api/agent/queue/available (mixed priority & id order)
  const pLowOlder = await send(201, 'tasks', '', {
    title: 'Page Low Older', priority: 'low', assigneeKind: 'agent', assigneeId: agentA.id, queueEnabled: true,
  })
  const pHighOldest = await send(201, 'tasks', '', {
    title: 'Page High', priority: 'high', assigneeKind: 'agent', assigneeId: agentA.id, queueEnabled: true,
  })
  const pLowNewest = await send(201, 'tasks', '', {
    title: 'Page Low Newest', priority: 'low', assigneeKind: 'agent', assigneeId: agentA.id, queueEnabled: true,
  })
  const pHighDueSoon = await send(201, 'tasks', '', {
    title: 'Page High Due Soon', priority: 'high', dueDate: '2027-01-10', assigneeKind: 'agent', assigneeId: agentA.id, queueEnabled: true,
  })
  const page1 = await send(200, 'agent/queue/available?limit=2', agentA.token)
  assert.deepEqual(page1.items.map((x: any) => x.id), [pHighDueSoon.id, pHighOldest.id])
  assert.match(page1.nextCursor, /^0_-?\d+_\d+$/)
  // Reject bare numeric cursor
  await send(400, 'agent/queue/available?limit=2&cursor=1', agentA.token)
  const page2 = await send(200, `agent/queue/available?limit=2&cursor=${encodeURIComponent(page1.nextCursor)}`, agentA.token)
  assert.deepEqual(page2.items.map((x: any) => x.id), [pLowNewest.id, pLowOlder.id])
  assert.equal(page2.nextCursor, null)
  // Confirm zero duplicates and zero missing across pages
  const combined = [...page1.items, ...page2.items].map((x: any) => x.id)
  assert.equal(new Set(combined).size, combined.length)
  assert.ok(combined.includes(pLowOlder.id) && combined.includes(pHighOldest.id) && combined.includes(pLowNewest.id) && combined.includes(pHighDueSoon.id))

  // Auto-claim without taskId: priority + mixed due_date/due_at (with non-UTC offset) + NULL + id DESC tie-break
  // Create a fresh agent C so prior tasks from A/B do not interfere
  const agentC = await send(201, 'auth/agents', '', {
    name: 'worker-c', scopes: fullScopes, expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  })
  const cBlocker = await send(201, 'tasks', '', { title: 'C Blocker' })
  // Blocked high-priority task must be skipped
  await send(201, 'tasks', '', {
    title: 'C Blocked High', priority: 'high', dueDate: '2026-01-01', dependsOnTaskId: cBlocker.id,
    assigneeKind: 'agent', assigneeId: agentC.id, queueEnabled: true,
  })
  // Disabled high-priority task must be skipped
  await send(201, 'tasks', '', {
    title: 'C Disabled High', priority: 'high', dueDate: '2026-01-01',
    assigneeKind: 'agent', assigneeId: agentC.id, queueEnabled: false,
  })
  // Tasks to verify exact claim order (high dueAt +08:00 earlier in UTC than dueAt Z < dueDate < NULL, then low)
  // 2027-01-10T10:00:00+08:00 == 2027-01-10T02:00:00Z (earlier than 2027-01-10T05:00:00Z, even though text '10' > '05'!)
  const cHighUndatedOlder = await send(201, 'tasks', '', {
    title: 'C High Undated Older', priority: 'high',
    assigneeKind: 'agent', assigneeId: agentC.id, queueEnabled: true,
  })
  const cHighUndatedNewer = await send(201, 'tasks', '', {
    title: 'C High Undated Newer', priority: 'high',
    assigneeKind: 'agent', assigneeId: agentC.id, queueEnabled: true,
  })
  const cHighDueDate = await send(201, 'tasks', '', {
    title: 'C High DueDate', priority: 'high', dueDate: '2027-01-10', // 2027-01-10T15:59:59.999Z
    assigneeKind: 'agent', assigneeId: agentC.id, queueEnabled: true,
  })
  const cHighDueAtUtc = await send(201, 'tasks', '', {
    title: 'C High DueAt UTC', priority: 'high', dueAt: '2027-01-10T05:00:00.000Z',
    assigneeKind: 'agent', assigneeId: agentC.id, queueEnabled: true,
  })
  const cHighDueAtOffset = await send(201, 'tasks', '', {
    title: 'C High DueAt +08', priority: 'high', dueAt: '2027-01-10T10:00:00+08:00',
    assigneeKind: 'agent', assigneeId: agentC.id, queueEnabled: true,
  })
  const cLow = await send(201, 'tasks', '', {
    title: 'C Low', priority: 'low', dueDate: '2026-06-01',
    assigneeKind: 'agent', assigneeId: agentC.id, queueEnabled: true,
  })

  const expectedOrder = [
    cHighDueAtOffset.id,
    cHighDueAtUtc.id,
    cHighDueDate.id,
    cHighUndatedNewer.id,
    cHighUndatedOlder.id,
    cLow.id,
  ]
  const cAvailAll = await send(200, 'agent/queue/available?limit=20', agentC.token)
  assert.deepEqual(cAvailAll.items.map((x: any) => x.id), expectedOrder)

  const claimedAuto: any[] = []
  for (let i = 0; i < expectedOrder.length; i++) {
    const c = await send(200, 'agent/queue/claim', agentC.token, { workerId: `auto-w-${i}` }, `auto-c-${i}`)
    claimedAuto.push(c)
    assert.equal(c.taskId, expectedOrder[i], `auto-claim #${i} order mismatch`)
  }
  // When all eligible tasks are leased, auto-claim returns 409 no_available_task
  const noneLeft = await send(409, 'agent/queue/claim', agentC.token, { workerId: 'auto-w-none' }, 'auto-c-none')
  assert.equal(noneLeft.code, 'no_available_task')

  // Repeated heartbeats: first transitions leased->running, second stays running and keeps taskVersion stable
  const ac0 = claimedAuto[0]
  const hbA1 = await send(200, `agent/queue/attempts/${ac0.attemptId}/heartbeat`, agentC.token, {
    fencingEpoch: ac0.fencingEpoch, leaseProof: ac0.leaseProof, version: ac0.version,
    taskVersion: ac0.taskVersion, progress: 'step 1',
  }, 'auto-hb-1')
  assert.equal(hbA1.state, 'running')
  assert.equal(hbA1.version, 2)
  assert.equal(hbA1.taskVersion, ac0.taskVersion)
  const hbA2 = await send(200, `agent/queue/attempts/${ac0.attemptId}/heartbeat`, agentC.token, {
    fencingEpoch: ac0.fencingEpoch, leaseProof: ac0.leaseProof, version: hbA1.version,
    taskVersion: ac0.taskVersion, progress: 'step 2', checkpointRef: 'ckpt:2',
  }, 'auto-hb-2')
  assert.equal(hbA2.state, 'running')
  assert.equal(hbA2.version, 3)
  assert.equal(hbA2.taskVersion, ac0.taskVersion)
  assert.equal(hbA2.checkpointRef, 'ckpt:2')
  // Idempotent replay of second heartbeat still works
  const hbA2Replay = await send(200, `agent/queue/attempts/${ac0.attemptId}/heartbeat`, agentC.token, {
    fencingEpoch: ac0.fencingEpoch, leaseProof: ac0.leaseProof, version: hbA1.version,
    taskVersion: ac0.taskVersion, progress: 'step 2', checkpointRef: 'ckpt:2',
  }, 'auto-hb-2')
  assert.equal(hbA2Replay.replayed, true)
  assert.equal(hbA2Replay.version, 3)

  // Terminal failure on manual_only task moves queue_state to failed without affecting earlier heartbeats/fencing
  const failRes = await send(200, `agent/queue/attempts/${ac0.attemptId}/fail`, agentC.token, {
    fencingEpoch: ac0.fencingEpoch, leaseProof: ac0.leaseProof, version: hbA2.version,
    taskVersion: ac0.taskVersion, failureCode: 'transient', retryClass: 'none', reason: 'test fail',
  }, 'auto-fail-1')
  assert.equal(failRes.queueState, 'failed')

  void pg
}
