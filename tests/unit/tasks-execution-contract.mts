import assert from 'node:assert/strict'
import type { Hono } from 'hono'
import { nextProgress } from '../../server/contexts/queue/domain/work-trace.js'

export async function executionContract(
  app: Hono,
  sql: (query: string) => Promise<readonly Record<string, unknown>[]>,
) {
  const setup = await app.request('/api/auth/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'exec-filter-password-123' }),
  })
  assert.equal(setup.status, 200)
  const cookie = setup.headers.get('set-cookie')!.split(';')[0]

  const req = async (path: string, data?: unknown, method = data ? 'POST' : 'GET', headers: Record<string, string> = {}) => {
    const res = await app.request('/api/' + path, {
      method,
      headers: { Cookie: cookie, 'Content-Type': 'application/json', ...headers },
      body: data ? JSON.stringify(data) : undefined,
    })
    assert.ok(res.ok, `${method} ${path} -> ${res.status} ${await res.clone().text()}`)
    return res.json() as Promise<any>
  }

  const agent = await req('auth/agents', {
    name: 'ExecWorker',
    scopes: ['tasks:read', 'tasks:write', 'queue:claim', 'queue:report'],
    taskIds: '*',
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  })
  const agentHeaders = (key: string) => ({ Authorization: 'Bearer ' + agent.token, 'Idempotency-Key': key })

  // Agent cannot use owner-only execution filter
  const denied = await app.request('/api/agent/tasks?execution=running', {
    headers: { Authorization: 'Bearer ' + agent.token },
  })
  assert.equal(denied.status, 400)

  // Invalid execution filter rejected
  const invalid = await app.request('/api/tasks?execution=bogus', {
    headers: { Cookie: cookie },
  })
  assert.equal(invalid.status, 400)

  // 1. Expired (swept unknown) task with delivered trace and lease_expired
  const expiredSwept = await req('tasks', {
    title: 'ExpiredSwept',
    assigneeKind: 'agent',
    assigneeId: agent.id,
    queueEnabled: true,
  })
  const c1 = await req('agent/queue/claim', { taskId: expiredSwept.id, workerId: 'w1' }, 'POST', agentHeaders('c1'))
  const t1 = new Date(Date.now() - 180_000).toISOString()
  const t2 = new Date(Date.now() - 120_000).toISOString()
  const deliveredTrace = nextProgress(
    { progress_summary: nextProgress({ progress_summary: '', external_run_id: null }, undefined, 'req-exp', {
      status: 'accepted', sessionId: 'sess-exp', botId: 'bot-1', botName: 'Bot', handle: '@bot', host: 'local', hostLabel: '', project: 'P',
    }, t1), external_run_id: 'req-exp' },
    undefined, 'req-exp',
    { status: 'delivered', sessionId: 'sess-exp', botId: 'bot-1', botName: 'Bot', handle: '@bot', host: 'local', hostLabel: '', project: 'P' },
    t2,
  )
  await sql(`UPDATE queue_attempts SET state='expired', failure_code='lease_expired', finished_at='${t2}', lease_until='${t2}', progress_summary='${deliveredTrace.replace(/'/g, "''")}' WHERE id=${c1.attemptId}`)
  await sql(`UPDATE tasks SET queue_state='unknown' WHERE id=${expiredSwept.id}`)

  // Scenario 1: when ONLY the expired task exists, running=0 and recovery=1 with hint metadata
  const onlyExpiredRunning = await req('tasks?execution=running')
  assert.equal(onlyExpiredRunning.total, 0)
  assert.deepEqual(onlyExpiredRunning.items, [])
  const onlyExpiredRecovery = await req('tasks?execution=recovery')
  assert.equal(onlyExpiredRecovery.total, 1)
  assert.equal(onlyExpiredRecovery.items[0].id, expiredSwept.id)
  assert.equal(onlyExpiredRecovery.items[0].executionState, 'recovery')
  assert.equal(onlyExpiredRecovery.items[0].executionStage, 'unknown')
  assert.equal(onlyExpiredRecovery.items[0].executionHint.failureCode, 'lease_expired')
  assert.equal(onlyExpiredRecovery.items[0].executionHint.attemptState, 'expired')
  assert.equal(onlyExpiredRecovery.items[0].executionHint.lastWorkStatus, 'delivered')

  // 2. Stale lease (not yet swept by scheduler) must also be recovery, NOT running
  const staleUnswept = await req('tasks', {
    title: 'StaleUnswept',
    assigneeKind: 'agent',
    assigneeId: agent.id,
    queueEnabled: true,
  })
  const c2 = await req('agent/queue/claim', { taskId: staleUnswept.id, workerId: 'w2' }, 'POST', agentHeaders('c2'))
  const pastLease = new Date(Date.now() - 60_000).toISOString()
  await sql(`UPDATE queue_attempts SET lease_until='${pastLease}' WHERE id=${c2.attemptId}`)

  // 3. Delivery blocked while lease is still active -> recovery
  const deliveryBlocked = await req('tasks', {
    title: 'DeliveryBlocked',
    assigneeKind: 'agent',
    assigneeId: agent.id,
    queueEnabled: true,
  })
  const c3 = await req('agent/queue/claim', { taskId: deliveryBlocked.id, workerId: 'w3' }, 'POST', agentHeaders('c3'))
  const nowIso = new Date().toISOString()
  const blockedTrace = nextProgress(
    { progress_summary: nextProgress({ progress_summary: '', external_run_id: null }, undefined, 'req-blk', {
      status: 'accepted', sessionId: 'sess-blk', botId: 'bot-1', botName: 'Bot', handle: '@bot', host: 'local', hostLabel: '', project: 'P',
    }, nowIso), external_run_id: 'req-blk' },
    undefined, 'req-blk',
    { status: 'delivered', sessionId: 'sess-blk', botId: 'bot-1', botName: 'Bot', handle: '@bot', host: 'local', hostLabel: '', project: 'P', deliveryStage: 'validating', deliveryError: 'reply_invalid_json' },
    nowIso,
  )
  await sql(`UPDATE queue_attempts SET state='running', progress_summary='${blockedTrace.replace(/'/g, "''")}' WHERE id=${c3.attemptId}`)
  await sql(`UPDATE tasks SET queue_state='running' WHERE id=${deliveryBlocked.id}`)

  // 4. Valid active lease -> running
  const active = await req('tasks', {
    title: 'ValidActiveLease',
    assigneeKind: 'agent',
    assigneeId: agent.id,
    queueEnabled: true,
  })
  await req('agent/queue/claim', { taskId: active.id, workerId: 'w4' }, 'POST', agentHeaders('c4'))

  // 5. Queued awaiting claim
  const queued = await req('tasks', {
    title: 'AwaitingClaim',
    assigneeKind: 'agent',
    assigneeId: agent.id,
    queueEnabled: true,
  })

  // 6. Released previously-expired task back to queued -> must be queued, NOT recovery
  const released = await req('tasks', {
    title: 'ReleasedToQueued',
    assigneeKind: 'agent',
    assigneeId: agent.id,
    queueEnabled: true,
  })
  const c6 = await req('agent/queue/claim', { taskId: released.id, workerId: 'w6' }, 'POST', agentHeaders('c6'))
  await sql(`UPDATE queue_attempts SET state='expired', failure_code='lease_expired', finished_at='${t2}', lease_until='${t2}' WHERE id=${c6.attemptId}`)
  await sql(`UPDATE tasks SET queue_state='unknown' WHERE id=${released.id}`)
  const releasedDetail = await req('tasks/' + released.id)
  await req(`tasks/${released.id}/attempts/release`, { version: releasedDetail.version, reason: 'retry' })

  // 7. Manual owner task in progress
  const manual = await req('tasks', { title: 'ManualDoing' })
  await req('tasks/' + manual.id, { version: manual.version, status: 'doing' }, 'PATCH')

  // 8. Awaiting review
  const review = await req('tasks', { title: 'InReview' })
  await req(`tasks/${review.id}/submit`, { version: review.version, summary: 'done' })

  // 9. Cancelled task must appear in none of the execution filters
  const cancelled = await req('tasks', { title: 'CancelledTask' })
  await req(`tasks/${cancelled.id}/cancel`, { version: cancelled.version })

  // Verify each execution bucket returns strictly the matching tasks
  const runningList = await req('tasks?execution=running')
  assert.deepEqual(runningList.items.map((x: any) => x.id), [active.id])
  assert.equal(runningList.total, 1)

  const recoveryList = await req('tasks?execution=recovery')
  assert.deepEqual(recoveryList.items.map((x: any) => x.id).sort((a: number, b: number) => a - b), [expiredSwept.id, staleUnswept.id, deliveryBlocked.id].sort((a, b) => a - b))
  assert.equal(recoveryList.total, 3)

  // Pagination works accurately with JS-classified execution=recovery
  const recPage1 = await req('tasks?execution=recovery&limit=2')
  assert.equal(recPage1.total, 3)
  assert.equal(recPage1.items.length, 2)
  assert.ok(recPage1.nextCursor)
  const recPage2 = await req('tasks?execution=recovery&limit=2&cursor=' + encodeURIComponent(recPage1.nextCursor))
  assert.equal(recPage2.total, 3)
  assert.equal(recPage2.items.length, 1)
  assert.equal(recPage2.nextCursor, null)
  assert.deepEqual(
    [...recPage1.items, ...recPage2.items].map((x: any) => x.id).sort((a: number, b: number) => a - b),
    [expiredSwept.id, staleUnswept.id, deliveryBlocked.id].sort((a, b) => a - b),
  )

  const queuedList = await req('tasks?execution=queued')
  assert.deepEqual(queuedList.items.map((x: any) => x.id).sort((a: number, b: number) => a - b), [queued.id, released.id].sort((a, b) => a - b))
  assert.equal(queuedList.total, 2)
  const releasedRow = queuedList.items.find((x: any) => x.id === released.id)
  assert.equal(releasedRow.executionHint, undefined)

  const manualList = await req('tasks?execution=manual')
  assert.deepEqual(manualList.items.map((x: any) => x.id), [manual.id])
  assert.equal(manualList.total, 1)

  const reviewList = await req('tasks?view=in_review')
  assert.deepEqual(reviewList.items.map((x: any) => x.id), [review.id])
  assert.equal(reviewList.items[0].executionState, 'awaiting_review')

  // Verify expired task record itself was NOT mutated by read-only list calls
  const checkExpired = await req('tasks/' + expiredSwept.id)
  assert.equal(checkExpired.status, 'doing')
  assert.equal(checkExpired.queueState, 'unknown')
  assert.equal(checkExpired.executionState, 'recovery')
  assert.equal(checkExpired.executionStage, 'unknown')
  assert.equal(checkExpired.executionHint.failureCode, 'lease_expired')

  // 项目工作台只读聚合，外部取消不能等同于业务取消。保留项目外的已重入队任务。
  const project = await req('projects', { name: 'Execution board' })
  const done = await req('tasks', { title: 'Approved' })
  await req(`tasks/${done.id}/approve`, { version: done.version })
  const external = await req('tasks', {
    title: 'External cancellation', priority: 'high', assigneeKind: 'agent', assigneeId: agent.id, queueEnabled: true,
  })
  const claim = await req('agent/queue/claim', { taskId: external.id, workerId: 'external' }, 'POST', agentHeaders('external'))
  const work = { sessionId: 'stop', botId: 'bot-1', botName: 'Bot', handle: '@bot', host: 'local' as const, hostLabel: '', project: 'P' }
  const accepted = nextProgress({ progress_summary: '', external_run_id: null }, undefined, 'req-stop', { ...work, status: 'accepted' }, t1)
  const trace = nextProgress({ progress_summary: accepted, external_run_id: 'req-stop' }, undefined, 'req-stop',
    { ...work, status: 'cancelled' }, nowIso)
  await sql(`UPDATE queue_attempts SET progress_summary='${trace.replace(/'/g, "''")}' WHERE id=${claim.attemptId}`)
  const members = [expiredSwept, staleUnswept, deliveryBlocked, active, queued, manual, review, cancelled, done, external]
  for (const { id } of members) await req(`projects/${project.id}/links`, { kind: 'task', id })
  const snapshot = async () => ({
    tasks: await sql('SELECT id,version,status,queue_state,queue_fencing_epoch FROM tasks ORDER BY id'),
    attempts: await sql('SELECT id,task_id,version,state,attempt_no FROM queue_attempts ORDER BY id'),
  })
  const before = await snapshot()
  const board = await req(`projects/${project.id}?materials=1`)
  assert.deepEqual(board.taskProgress, { todo: 1, doing: 6, in_review: 1, done: 1, cancelled: 1, blocked: 0 })
  assert.deepEqual(board.taskExecution, { running: 1, recovery: 4, queued: 1, manual: 1, awaiting_review: 1 })
  const path = 'tasks?projectId=' + project.id
  const all = (await req('tasks')).items
  const rows = (await req(path)).items
  assert.equal(rows.length, members.length)
  const collab = await req('collab/overview')
  const worker = collab.agents.find((a: any) => a.id === agent.id)
  const working = [...worker.activeTasks, ...collab.ownerActiveTasks]
  for (const lease of worker.activeLeases) {
    const task = working.find(x => x.id === lease.taskId)
    assert.equal(lease.executionState, task.executionState)
    assert.equal(lease.executionStage, task.executionStage)
  }
  for (const item of rows) {
    assert.deepEqual(item, all.find((x: any) => x.id === item.id))
    if (['todo','doing'].includes(item.status)) {
      const other = working.find(x => x.id === item.id)
      assert.equal(other.executionState, item.executionState)
      assert.equal(other.executionStage, item.executionStage)
      assert.deepEqual(other.executionHint, item.executionHint)
    }
  }
  const top = (await req(path + '&view=next&limit=1')).items[0]
  assert.deepEqual(top, rows.find((x: any) => x.id === external.id))
  assert.equal(top.executionStage, 'cancelled')
  assert.equal(top.executionHint.lastWorkStatus, 'cancelled')
  for (const execution of ['running','recovery','queued','manual']) {
    const page = await req(path + '&execution=' + execution)
    assert.equal(page.total, board.taskExecution[execution])
    assert.deepEqual(page.items, rows.filter((item: any) => item.executionState === execution))
  }
  assert.deepEqual(await snapshot(), before)

  // Unsafe / invalid failure_code must be dropped from executionHint (whitelist via workErrorCode)
  const badFailure = await req('tasks', {
    title: 'BadFailureCode',
    assigneeKind: 'agent',
    assigneeId: agent.id,
    queueEnabled: true,
  })
  const cBad = await req('agent/queue/claim', { taskId: badFailure.id, workerId: 'w-bad' }, 'POST', agentHeaders('c-bad'))
  const fakeSecret = 'pfa_' + 'x'.repeat(43)
  await sql(`UPDATE queue_attempts SET state='failed', failure_code='${fakeSecret}', finished_at='${t2}', lease_until='${t2}' WHERE id=${cBad.attemptId}`)
  await sql(`UPDATE tasks SET queue_state='failed' WHERE id=${badFailure.id}`)
  const badRow = (await req('tasks?execution=recovery')).items.find((x: any) => x.id === badFailure.id)
  assert.ok(badRow)
  assert.equal(badRow.executionHint.failureCode, null)
  assert.equal(badRow.executionHint.attemptState, 'failed')
  assert.doesNotMatch(JSON.stringify(badRow), new RegExp(fakeSecret))

  // Verify no sensitive leaseProof / lease_id_hash leaked
  const serialized = JSON.stringify({ runningList, recoveryList, queuedList, manualList, checkExpired, badRow })
  assert.doesNotMatch(serialized, /leaseProof|lease_id_hash|worker_id_opaque/)
}
