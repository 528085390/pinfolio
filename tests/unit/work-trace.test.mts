import test from 'node:test'
import assert from 'node:assert/strict'
import { workId, workLabel, type WorkObservation } from '../../shared/kettu.js'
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
