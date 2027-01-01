import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyTaskExecution, deriveAttemptStage, workErrorCode, workId, workLabel, type WorkObservation } from '../../shared/kettu.js'
import { decodeTrace, nextProgress, workPrefix } from '../../server/contexts/queue/domain/work-trace.js'

const base: WorkObservation = {
  status: 'accepted',
  sessionId: null,
  botId: 'bot-alpha',
  botName: 'Alpha Bot',
  handle: '@alpha',
  host: 'local',
  hostLabel: 'workstation-1',
  project: 'Pinfolio',
}

test('workId and workLabel reject credentials, paths, control chars and invalid ids', () => {
  assert.equal(workId('req-1_abc.2:3'), true)
  assert.equal(workId('session-49'), true)
  for (const bad of ['', null, undefined, '../escape', 'a/b', 'a b', 'pfa_' + 'z'.repeat(43), 'pfl_' + 'x'.repeat(43), '.hidden']) {
    assert.equal(workId(bad), false, 'expected invalid id: ' + String(bad))
  }
  assert.equal(workLabel(''), true)
  assert.equal(workLabel('Pinfolio Demo'), true)
  for (const bad of ['a/b', 'C:\\Users\\x', 'token=abc', 'pfa_' + 'z'.repeat(43), 'x'.repeat(65), 'line1\nline2', '\u202eabc']) {
    assert.equal(workLabel(bad), false, 'expected invalid label: ' + String(bad))
  }
})

test('nextProgress records firstSeen timestamps, keeps sessionId immutable and blocks raw prefix spoofing', () => {
  const t1 = '2026-12-31T01:00:00.000Z'
  const t2 = '2026-12-31T01:00:10.000Z'
  const t3 = '2026-12-31T01:00:20.000Z'

  // Plain progress stays untouched
  assert.equal(nextProgress({ progress_summary: '' }, 'step 1', null, undefined, t1), 'step 1')

  // First structured observation must be accepted
  assert.throws(() => nextProgress({ progress_summary: '', external_run_id: null }, 'Kettu running', 'req-1',
    { ...base, status: 'running' }, t1))

  const p1 = nextProgress({ progress_summary: '', external_run_id: null }, 'Kettu accepted', 'req-1', base, t1)
  assert.ok(p1.startsWith(workPrefix))
  const d1 = decodeTrace(p1)
  assert.ok(d1)
  assert.equal(d1.status, 'accepted')
  assert.equal(d1.sessionId, null)
  assert.deepEqual(d1.firstSeen, { accepted: t1 })

  // Later observation can attach verified sessionId and preserves firstSeen.accepted
  const p2 = nextProgress({ progress_summary: p1, external_run_id: 'req-1' }, 'Kettu waiting_user', 'req-1',
    { ...base, status: 'waiting_user', sessionId: 'sess-9' }, t2)
  const d2 = decodeTrace(p2)
  assert.ok(d2)
  assert.equal(d2.sessionId, 'sess-9')
  assert.deepEqual(d2.firstSeen, { accepted: t1, waiting_user: t2 })

  // Session ID cannot be changed or cleared once established
  assert.throws(() => nextProgress({ progress_summary: p2, external_run_id: 'req-1' }, 'Kettu running', 'req-1',
    { ...base, status: 'running', sessionId: 'sess-other' }, t3))
  assert.throws(() => nextProgress({ progress_summary: p2, external_run_id: 'req-1' }, 'Kettu running', 'req-1',
    { ...base, status: 'running', sessionId: null }, t3))

  // Bot or project mismatch rejected
  assert.throws(() => nextProgress({ progress_summary: p2, external_run_id: 'req-1' }, 'Kettu running', 'req-1',
    { ...base, status: 'running', sessionId: 'sess-9', botId: 'bot-other' }, t3))
  assert.throws(() => nextProgress({ progress_summary: p2, external_run_id: 'req-1' }, 'Kettu running', 'req-1',
    { ...base, status: 'running', sessionId: 'sess-9', project: 'Other' }, t3))

  // Unstructured overwrite or externalRunId swap rejected once trace exists
  assert.throws(() => nextProgress({ progress_summary: p2, external_run_id: 'req-1' }, 'manual overwrite', 'req-1', undefined, t3))
  assert.throws(() => nextProgress({ progress_summary: p2, external_run_id: 'req-1' }, undefined, 'req-2', undefined, t3))

  // Re-observing same status keeps original firstSeen timestamp
  const p3 = nextProgress({ progress_summary: p2, external_run_id: 'req-1' }, 'Kettu waiting_user', 'req-1',
    { ...base, status: 'waiting_user', sessionId: 'sess-9' }, t3)
  assert.equal(decodeTrace(p3)?.firstSeen.waiting_user, t2)

  // Corrupted or non-prefixed strings return null
  assert.equal(decodeTrace('plain progress'), null)
  assert.equal(decodeTrace(workPrefix + '{not-json'), null)
  assert.equal(decodeTrace(workPrefix + JSON.stringify({ ...base, firstSeen: {} })), null)
})

test('delivery-blocked metadata validates strictly, preserves deliveryFailedAt, and derives stage transitions', () => {
  const t1 = '2026-12-31T16:59:37.000Z'
  const t2 = '2026-12-31T17:00:08.000Z'
  const t3 = '2026-12-31T17:00:09.000Z'
  const t4 = '2026-12-31T17:00:20.000Z'
  const leaseFuture = '2026-12-31T17:05:08.000Z'

  assert.equal(workErrorCode('reply_invalid_json'), true)
  assert.equal(workErrorCode('http_403'), true)
  assert.equal(workErrorCode('Bad Code'), false)
  assert.equal(workErrorCode('pfa_' + 'z'.repeat(43)), false)

  const p1 = nextProgress({ progress_summary: '', external_run_id: null }, 'Kettu accepted', 'req-16', base, t1)
  const p2 = nextProgress({ progress_summary: p1, external_run_id: 'req-16' }, 'Kettu delivered', 'req-16',
    { ...base, status: 'delivered' }, t2)
  const d2 = decodeTrace(p2)!
  assert.equal(deriveAttemptStage({ state: 'running', lastHeartbeat: t2, leaseUntil: leaseFuture, kettu: d2 }, Date.parse(t2) + 5000), 'delivering')
  assert.equal(deriveAttemptStage({ state: 'running', lastHeartbeat: t2, leaseUntil: leaseFuture, kettu: d2 }, Date.parse(t2) + 45000), 'delivered_unconfirmed')
  assert.equal(deriveAttemptStage({ state: 'running', lastHeartbeat: t2, leaseUntil: leaseFuture, kettu: d2 }, Date.parse(leaseFuture) + 1), 'unknown')

  // Reject incomplete pair, wrong status, invalid stage, invalid error code
  assert.throws(() => nextProgress({ progress_summary: p2, external_run_id: 'req-16' }, 'Kettu delivered', 'req-16',
    { ...base, status: 'delivered', deliveryStage: 'validating' }, t3))
  assert.throws(() => nextProgress({ progress_summary: p2, external_run_id: 'req-16' }, 'Kettu delivered', 'req-16',
    { ...base, status: 'delivered', deliveryError: 'reply_invalid_json' }, t3))
  assert.throws(() => nextProgress({ progress_summary: p1, external_run_id: 'req-16' }, 'Kettu running', 'req-16',
    { ...base, status: 'running', deliveryStage: 'validating', deliveryError: 'reply_invalid_json' }, t3))
  assert.throws(() => nextProgress({ progress_summary: p2, external_run_id: 'req-16' }, 'Kettu delivered', 'req-16',
    { ...base, status: 'delivered', deliveryStage: 'bad_stage' as any, deliveryError: 'reply_invalid_json' }, t3))
  assert.throws(() => nextProgress({ progress_summary: p2, external_run_id: 'req-16' }, 'Kettu delivered', 'req-16',
    { ...base, status: 'delivered', deliveryStage: 'validating', deliveryError: 'pfa_' + 'z'.repeat(43) }, t3))

  // Record delivery block and keep deliveryFailedAt on repeat, update on new stage/error
  const p3 = nextProgress({ progress_summary: p2, external_run_id: 'req-16' }, 'Kettu delivered', 'req-16',
    { ...base, status: 'delivered', deliveryStage: 'validating', deliveryError: 'reply_invalid_json' }, t3)
  const d3 = decodeTrace(p3)!
  assert.equal(d3.deliveryStage, 'validating')
  assert.equal(d3.deliveryError, 'reply_invalid_json')
  assert.equal(d3.deliveryFailedAt, t3)
  assert.equal(d3.firstSeen.delivered, t2)
  assert.equal(deriveAttemptStage({ state: 'running', lastHeartbeat: t3, leaseUntil: leaseFuture, kettu: d3 }, Date.parse(t3) + 1000), 'delivery_blocked')
  assert.equal(deriveAttemptStage({ state: 'submitted', lastHeartbeat: t3, leaseUntil: leaseFuture, kettu: d3 }, Date.parse(t3) + 1000), 'submitted')

  const p4 = nextProgress({ progress_summary: p3, external_run_id: 'req-16' }, 'Kettu delivered', 'req-16',
    { ...base, status: 'delivered', deliveryStage: 'validating', deliveryError: 'reply_invalid_json' }, t4)
  assert.equal(decodeTrace(p4)?.deliveryFailedAt, t3)

  const p5 = nextProgress({ progress_summary: p4, external_run_id: 'req-16' }, 'Kettu delivered', 'req-16',
    { ...base, status: 'delivered', deliveryStage: 'note_create', deliveryError: 'http_403' }, t4)
  assert.equal(decodeTrace(p5)?.deliveryStage, 'note_create')
  assert.equal(decodeTrace(p5)?.deliveryError, 'http_403')
  assert.equal(decodeTrace(p5)?.deliveryFailedAt, t4)
})

test('classifyTaskExecution separates running, recovery, queued, manual, awaiting_review, todo and closed', () => {
  const nowMs = Date.parse('2027-01-01T12:00:00.000Z')
  const future = '2027-01-01T12:05:00.000Z'
  const past = '2027-01-01T11:59:59.000Z'
  const recentDelivered = '2027-01-01T11:59:45.000Z'
  const staleDelivered = '2027-01-01T11:59:00.000Z'
  const trace = (status: WorkObservation['status'], extra: Partial<WorkObservation> = {}, seenAt = staleDelivered) => ({
    ...base,
    status,
    ...extra,
    firstSeen: { accepted: '2027-01-01T11:58:00.000Z', [status]: seenAt },
  })

  // Active valid leases count as running
  assert.equal(classifyTaskExecution({ status: 'doing', queueState: 'leased' }, { state: 'leased', leaseUntil: future }, nowMs).executionState, 'running')
  assert.equal(classifyTaskExecution({ status: 'doing', queueState: 'running' }, { state: 'running', leaseUntil: future, kettu: trace('running') }, nowMs).executionState, 'running')
  assert.equal(classifyTaskExecution({ status: 'doing', queueState: 'running' }, { state: 'running', leaseUntil: future, kettu: trace('waiting_user') }, nowMs).executionState, 'running')
  assert.equal(classifyTaskExecution({ status: 'doing', queueState: 'running' }, { state: 'running', leaseUntil: future, lastHeartbeat: recentDelivered, kettu: trace('delivered', {}, recentDelivered) }, nowMs).executionState, 'running')

  // Expired lease (even before sweeper flips tasks.queue_state) counts as recovery, never running
  const staleLease = classifyTaskExecution({ status: 'doing', queueState: 'running' }, { state: 'running', leaseUntil: past, kettu: trace('delivered') }, nowMs)
  assert.equal(staleLease.executionState, 'recovery')
  assert.equal(staleLease.executionStage, 'unknown')

  // Swept unknown/failed states without active attempt count as recovery
  const sweptUnknown = classifyTaskExecution({ status: 'doing', queueState: 'unknown' }, null, nowMs)
  assert.equal(sweptUnknown.executionState, 'recovery')
  assert.equal(sweptUnknown.executionStage, 'unknown')
  const sweptFailed = classifyTaskExecution({ status: 'doing', queueState: 'failed' }, null, nowMs)
  assert.equal(sweptFailed.executionState, 'recovery')
  assert.equal(sweptFailed.executionStage, 'failed')

  // Orphan leased/running without active attempt row is treated as recovery, not running
  assert.equal(classifyTaskExecution({ status: 'doing', queueState: 'running' }, null, nowMs).executionState, 'recovery')
  assert.equal(classifyTaskExecution({ status: 'doing', queueState: 'leased' }, null, nowMs).executionState, 'recovery')

  // Delivery blocked and delivered_unconfirmed count as recovery
  const blocked = classifyTaskExecution({ status: 'doing', queueState: 'running' }, {
    state: 'running',
    leaseUntil: future,
    kettu: trace('delivered', { deliveryStage: 'validating', deliveryError: 'reply_invalid_json' }, recentDelivered),
  }, nowMs)
  assert.equal(blocked.executionState, 'recovery')
  assert.equal(blocked.executionStage, 'delivery_blocked')
  const unconfirmed = classifyTaskExecution({ status: 'doing', queueState: 'running' }, {
    state: 'running',
    leaseUntil: future,
    lastHeartbeat: staleDelivered,
    kettu: trace('delivered', {}, staleDelivered),
  }, nowMs)
  assert.equal(unconfirmed.executionState, 'recovery')
  assert.equal(unconfirmed.executionStage, 'delivered_unconfirmed')

  // Queued, manual, awaiting_review, todo and closed
  assert.equal(classifyTaskExecution({ status: 'todo', queueState: 'queued' }, null, nowMs).executionState, 'queued')
  assert.equal(classifyTaskExecution({ status: 'doing', queueState: 'queued' }, null, nowMs).executionState, 'queued')
  assert.equal(classifyTaskExecution({ status: 'doing', queueState: 'idle' }, null, nowMs).executionState, 'manual')
  assert.equal(classifyTaskExecution({ status: 'todo', queueState: 'idle' }, null, nowMs).executionState, 'todo')
  assert.equal(classifyTaskExecution({ status: 'in_review', queueState: 'unknown' }, null, nowMs).executionState, 'awaiting_review')
  assert.equal(classifyTaskExecution({ status: 'done', queueState: 'unknown' }, null, nowMs).executionState, 'closed')
  assert.equal(classifyTaskExecution({ status: 'cancelled', queueState: 'unknown' }, null, nowMs).executionState, 'closed')
})
