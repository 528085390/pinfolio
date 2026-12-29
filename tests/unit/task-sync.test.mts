import test from 'node:test'
import assert from 'node:assert/strict'
import {
  classifySyncFailure,
  EMPTY_TASK_DRAFTS,
  getTaskUpdateFields,
  hasTaskDraft,
  shouldAutoPollTask,
  shouldDeferTaskUpdate,
  shouldLoadTaskQueue,
  shouldSkipAutoRefresh,
  TASK_DETAIL_POLL_MS,
  type QueueSnapshot,
  type TaskDiffSource,
} from '../../web/lib/task-sync.js'

const baseTask: TaskDiffSource = {
  version: 1,
  title: 'Benchmark providers',
  description: 'Compare A and B',
  status: 'todo',
  priority: 'normal',
  assigneeKind: 'agent',
  assigneeId: '7',
  assigneeName: 'Worker',
  queueState: 'queued',
}

test('TASK_DETAIL_POLL_MS fits within the 10-second expectation', () => {
  assert.ok(TASK_DETAIL_POLL_MS > 0 && TASK_DETAIL_POLL_MS <= 10_000)
})

test('shouldLoadTaskQueue checks queueEnabled, fencing epoch, and queueState', () => {
  assert.equal(shouldLoadTaskQueue({ queueEnabled: false, queueFencingEpoch: 0, queueState: 'idle' }), false)
  assert.equal(shouldLoadTaskQueue({ queueEnabled: true, queueFencingEpoch: 0, queueState: 'idle' }), true)
  assert.equal(shouldLoadTaskQueue({ queueEnabled: false, queueFencingEpoch: 1, queueState: 'idle' }), true)
  assert.equal(shouldLoadTaskQueue({ queueEnabled: false, queueFencingEpoch: 0, queueState: 'queued' }), true)
})

test('shouldAutoPollTask only polls open agent/queue tasks', () => {
  assert.equal(shouldAutoPollTask(undefined), false)
  assert.equal(shouldAutoPollTask({ status: 'todo', version: 1, assigneeKind: 'owner', queueState: 'idle' }), false)
  assert.equal(shouldAutoPollTask({ status: 'todo', version: 1, assigneeKind: 'agent', queueState: 'idle' }), true)
  assert.equal(shouldAutoPollTask({ status: 'doing', version: 2, assigneeKind: 'owner', queueEnabled: true, queueState: 'queued' }), true)
  assert.equal(shouldAutoPollTask({ status: 'in_review', version: 3, assigneeKind: 'agent', queueState: 'submitted' }), true)
  assert.equal(shouldAutoPollTask({ status: 'done', version: 4, assigneeKind: 'agent', queueEnabled: true, queueState: 'submitted' }), false)
  assert.equal(shouldAutoPollTask({ status: 'cancelled', version: 4, assigneeKind: 'agent', queueEnabled: true, queueState: 'queued' }), false)
  const queueWithActive: QueueSnapshot = {
    queueState: 'running',
    activeAttempt: {
      attemptNo: 1, state: 'running', version: 2,
      lastHeartbeat: '2026-12-30T00:00:00.000Z', leaseUntil: '2026-12-30T00:05:00.000Z',
      progressSummary: 'working', checkpointRef: null, externalRunId: null,
    },
    attempts: [],
  }
  assert.equal(shouldAutoPollTask({ status: 'doing', version: 2, assigneeKind: 'owner', queueState: 'idle' }, queueWithActive), true)
})

test('hasTaskDraft detects every local draft field and ignores whitespace-only text', () => {
  assert.equal(hasTaskDraft(EMPTY_TASK_DRAFTS), false)
  assert.equal(hasTaskDraft({ ...EMPTY_TASK_DRAFTS, noteBody: '   ' }), false)
  assert.equal(hasTaskDraft({ ...EMPTY_TASK_DRAFTS, editorDirty: true }), true)
  assert.equal(hasTaskDraft({ ...EMPTY_TASK_DRAFTS, noteBody: 'step 1 done' }), true)
  assert.equal(hasTaskDraft({ ...EMPTY_TASK_DRAFTS, summary: 'delivered' }), true)
  assert.equal(hasTaskDraft({ ...EMPTY_TASK_DRAFTS, hasResultNote: true }), true)
  assert.equal(hasTaskDraft({ ...EMPTY_TASK_DRAFTS, reason: 'need changes' }), true)
  assert.equal(hasTaskDraft({ ...EMPTY_TASK_DRAFTS, queueReason: 'manual stop' }), true)
})

test('shouldDeferTaskUpdate protects drafts on version bumps while allowing pure heartbeat updates', () => {
  const withNote = { ...EMPTY_TASK_DRAFTS, noteBody: 'draft note' }
  const withEdit = { ...EMPTY_TASK_DRAFTS, editorDirty: true }
  // Same version (pure heartbeat): never defer so progress updates live
  assert.equal(shouldDeferTaskUpdate(2, 2, withNote, 'auto'), false)
  assert.equal(shouldDeferTaskUpdate(2, 2, withEdit, 'manual'), false)
  // Version bump with no draft: update immediately
  assert.equal(shouldDeferTaskUpdate(1, 2, EMPTY_TASK_DRAFTS, 'auto'), false)
  assert.equal(shouldDeferTaskUpdate(1, 2, EMPTY_TASK_DRAFTS, 'manual'), false)
  // Initial load: never defer
  assert.equal(shouldDeferTaskUpdate(undefined, 2, withEdit, 'initial'), false)
  // Version bump with draft in auto or manual mode: defer
  assert.equal(shouldDeferTaskUpdate(1, 2, withNote, 'auto'), true)
  assert.equal(shouldDeferTaskUpdate(1, 2, withNote, 'manual'), true)
  assert.equal(shouldDeferTaskUpdate(1, 2, withEdit, 'auto'), true)
  // Recover after 409: allow text-draft-preserving refresh, still protect dirty Editor form
  assert.equal(shouldDeferTaskUpdate(1, 2, withNote, 'recover'), false)
  assert.equal(shouldDeferTaskUpdate(1, 2, withEdit, 'recover'), true)
})

test('classifySyncFailure distinguishes offline/network failure from HTTP errors', () => {
  assert.equal(classifySyncFailure(new Error('boom'), false), 'offline')
  assert.equal(classifySyncFailure(new TypeError('Failed to fetch'), true), 'offline')
  assert.equal(classifySyncFailure(Object.assign(new Error('500'), { status: 500 }), true), 'error')
  assert.equal(classifySyncFailure(Object.assign(new Error('503'), { status: 503 }), false), 'offline')
  assert.equal(classifySyncFailure(new Error('parse failed'), true), 'error')
})

test('shouldSkipAutoRefresh deduplicates inflight and rapid focus/visibility triggers', () => {
  assert.equal(shouldSkipAutoRefresh({ inFlight: true, lastAttemptAt: 0, now: 10_000 }), true)
  assert.equal(shouldSkipAutoRefresh({ inFlight: false, lastAttemptAt: 10_000, now: 10_500 }), true)
  assert.equal(shouldSkipAutoRefresh({ inFlight: false, lastAttemptAt: 10_000, now: 11_000 }), false)
  assert.equal(shouldSkipAutoRefresh({ inFlight: false, lastAttemptAt: 0, now: 100 }), false)
})

test('getTaskUpdateFields reports exact changed sections including queue progress', () => {
  const nextTask: TaskDiffSource = {
    ...baseTask,
    version: 2,
    status: 'doing',
    queueState: 'running',
    deliverySummary: 'Done v1',
  }
  const nextQueue: QueueSnapshot = {
    queueState: 'running',
    activeAttempt: {
      attemptNo: 1, state: 'running', version: 2,
      lastHeartbeat: '2026-12-30T00:01:00.000Z', leaseUntil: '2026-12-30T00:06:00.000Z',
      progressSummary: 'Compared two synthetic providers', checkpointRef: 'qa:bench', externalRunId: null,
    },
    attempts: [],
  }
  assert.deepEqual(
    getTaskUpdateFields(baseTask, nextTask, undefined, nextQueue),
    ['status', 'queueState', 'delivery', 'progress'],
  )
  assert.deepEqual(getTaskUpdateFields(baseTask, baseTask, undefined, undefined), [])
})
