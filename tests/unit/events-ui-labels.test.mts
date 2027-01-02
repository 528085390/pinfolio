import test from 'node:test'
import assert from 'node:assert/strict'
import { pageSubtitle } from '../../web/app/titles.js'
import { setLocale } from '../../web/lib/i18n/index.js'
import { eventSourceLabel, eventSummary, eventTypes, taskExecutionBadge } from '../../web/lib/workflow.js'

function withLocale(locale: 'zh' | 'en', fn: () => void) {
  const prevDoc = (globalThis as { document?: unknown }).document
  ;(globalThis as { document: unknown }).document = { documentElement: { lang: '' } }
  try {
    setLocale(locale)
    fn()
  } finally {
    setLocale('zh')
    if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document
    else (globalThis as { document: unknown }).document = prevDoc
  }
}

test('eventSourceLabel: task source uses Task events in zh and en (never Task overdue)', () => {
  withLocale('zh', () => {
    assert.equal(eventSourceLabel('task'), '任务事件')
    assert.equal(eventSourceLabel('monitor'), '监控故障')
    assert.equal(eventSourceLabel('backup'), '备份')
    assert.equal(eventSourceLabel('asset'), '资产到期')
    assert.equal(eventSourceLabel('host'), '主机指标')
  })
  withLocale('en', () => {
    assert.equal(eventSourceLabel('task'), 'Task events')
    assert.equal(eventSourceLabel('monitor'), 'Monitor incidents')
    assert.equal(eventSourceLabel('backup'), 'Backups')
    assert.equal(eventSourceLabel('asset'), 'Asset expiry')
    assert.equal(eventSourceLabel('host'), 'Host metrics')
  })
})

test('taskExecutionBadge: in_review with unknown queueState does not claim awaiting recovery', () => {
  withLocale('zh', () => {
    const badge = taskExecutionBadge({ status: 'in_review', queueState: 'unknown', executionState: 'awaiting_review' })
    assert.equal(badge?.label, '队列状态未知（待验收）')
    assert.ok(!badge?.label.includes('待恢复'))
  })
  withLocale('en', () => {
    const badge = taskExecutionBadge({ status: 'in_review', queueState: 'unknown', executionState: 'awaiting_review' })
    assert.equal(badge?.label, 'Queue outcome unknown (in review)')
    assert.ok(!badge?.label.toLowerCase().includes('recovery'))
  })
})

test('eventTypes: distinguishes task.overdue from all queue lifecycle event types in zh and en', () => {
  withLocale('zh', () => {
    const types = eventTypes()
    assert.equal(types['task.overdue'], '任务逾期')
    assert.equal(types['task.queue.claimed'], '任务已领取')
    assert.equal(types['task.queue.expired'], '任务租约过期')
    assert.equal(types['task.queue.submitted'], '任务队列已交付')
    assert.equal(types['task.queue.failed'], '任务队列执行失败')
    for (const qType of ['task.queue.claimed', 'task.queue.expired', 'task.queue.submitted', 'task.queue.failed']) {
      assert.ok(!types[qType].includes('逾期'), `${qType} must not be labelled overdue`)
    }
  })
  withLocale('en', () => {
    const types = eventTypes()
    assert.equal(types['task.overdue'], 'Task overdue')
    assert.equal(types['task.queue.claimed'], 'Task claimed')
    assert.equal(types['task.queue.expired'], 'Task lease expired')
    assert.equal(types['task.queue.submitted'], 'Task submitted via queue')
    assert.equal(types['task.queue.failed'], 'Task queue failed')
    for (const qType of ['task.queue.claimed', 'task.queue.expired', 'task.queue.submitted', 'task.queue.failed']) {
      assert.ok(!types[qType].toLowerCase().includes('overdue'), `${qType} must not be labelled overdue`)
    }
  })
})

test('eventSummary: localizes task.queue.* and task.overdue summaries and preserves unknown strings', () => {
  withLocale('zh', () => {
    assert.equal(
      eventSummary({ type: 'task.queue.claimed', summary: 'Task #1 claimed (attempt #1, epoch 1)' }),
      '任务 #1 已领取（第 1 次尝试，代次 1）',
    )
    assert.equal(
      eventSummary({ type: 'task.queue.claimed', summary: 'Task #2 claimed (attempt #3, epoch #4)' }),
      '任务 #2 已领取（第 3 次尝试，代次 4）',
    )
    assert.equal(
      eventSummary({ type: 'task.queue.submitted', summary: 'Task #1 submitted via queue attempt #1' }),
      '任务 #1 已通过队列交付（第 1 次尝试）',
    )
    assert.equal(
      eventSummary({ type: 'task.queue.expired', summary: 'Task #5 lease expired on attempt #2 (requeued)' }),
      '任务 #5 租约过期（第 2 次尝试，已重入队）',
    )
    assert.equal(
      eventSummary({ type: 'task.queue.expired', summary: 'Task #5 lease expired on attempt #2 (unknown outcome)' }),
      '任务 #5 租约过期（第 2 次尝试，当时结果未知）',
    )
    assert.equal(
      eventSummary({ type: 'task.queue.expired', summary: 'Task #5 lease expired on attempt #2' }),
      '任务 #5 租约过期（第 2 次尝试）',
    )
    assert.equal(
      eventSummary({ type: 'task.queue.failed', summary: 'Task #7 queue attempt #2 failed (worker_timeout)' }),
      '任务 #7 队列执行失败（第 2 次尝试，worker_timeout）',
    )
    assert.equal(
      eventSummary({ type: 'task.overdue', summary: 'Task overdue: Submit report' }),
      '任务逾期 · Submit report',
    )
    assert.equal(
      eventSummary({ type: 'task.queue.claimed', summary: 'Custom summary text' }),
      'Custom summary text',
    )
  })
  withLocale('en', () => {
    assert.equal(
      eventSummary({ type: 'task.queue.claimed', summary: 'Task #1 claimed (attempt #1, epoch 1)' }),
      'Task #1 claimed (attempt #1, epoch 1)',
    )
    assert.equal(
      eventSummary({ type: 'task.queue.submitted', summary: 'Task #1 submitted via queue attempt #1' }),
      'Task #1 submitted via queue (attempt #1)',
    )
    assert.equal(
      eventSummary({ type: 'task.queue.expired', summary: 'Task #5 lease expired on attempt #2 (requeued)' }),
      'Task #5 lease expired (attempt #2, requeued)',
    )
    assert.equal(
      eventSummary({ type: 'task.queue.expired', summary: 'Task #5 lease expired on attempt #2 (unknown outcome)' }),
      'Task #5 lease expired (attempt #2, outcome unknown at the time)',
    )
    assert.equal(
      eventSummary({ type: 'task.queue.failed', summary: 'Task #7 queue attempt #2 failed (worker_timeout)' }),
      'Task #7 queue attempt #2 failed (worker_timeout)',
    )
  })
})

test('pageSubtitle: events page uses Task events instead of Task overdue', () => {
  withLocale('zh', () => {
    assert.equal(pageSubtitle('events', { stats: null, mailSum: null, mon: null }), '监控故障、任务事件、处置与转待办')
  })
  withLocale('en', () => {
    assert.equal(
      pageSubtitle('events', { stats: null, mailSum: null, mon: null }),
      'Monitor incidents, task events, handling, and task conversion',
    )
  })
})
