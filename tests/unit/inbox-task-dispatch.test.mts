import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('SQLite inbox-to-task atomic dispatch contract (Issue #53)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-dispatch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  process.env.PINBOARD_DATA = dir
  process.env.PINBOARD_TEST_MODE = '1'
  const { db } = await import('../../server/db.js')
  try {
    const { createApp } = await import('../../server/app.js')
    const app = createApp()
    const sql = (q: string) => db.prepare(q).all() as readonly Record<string, unknown>[]
    const count = (tbl: string) => Number(sql(`SELECT COUNT(*) AS n FROM ${tbl}`)[0].n)

    const origin = 'http://localhost'
    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'test-password-1234' }),
    })
    assert.ok([200, 409].includes(setupRes.status))
    const loginRes = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'test-password-1234' }),
    })
    assert.equal(loginRes.status, 200)
    const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]

    const req = (path: string, init: RequestInit = {}, token = '') => {
      const headers: Record<string, string> = {
        origin,
        'sec-fetch-site': 'same-origin',
        ...(token ? { Authorization: 'Bearer ' + token } : { cookie }),
        ...(init.headers as Record<string, string> | undefined),
      }
      if (init.body && typeof init.body === 'string' && !headers['content-type']) {
        headers['content-type'] = 'application/json'
      }
      return app.request('/api' + path, { ...init, headers })
    }

    async function json<T = any>(status: number, path: string, init: RequestInit = {}, token = ''): Promise<T> {
      const res = await req(path, init, token)
      const text = await res.text()
      assert.equal(res.status, status, `${init.method ?? 'GET'} ${path} -> ${res.status}: ${text}`)
      return JSON.parse(text) as T
    }

    const future = new Date(Date.now() + 3600_000).toISOString()
    const proj = await json(201, '/projects', { method: 'POST', body: JSON.stringify({ name: 'Dispatch Lab' }) })
    const noTaskAgent = await json(201, '/auth/agents', {
      method: 'POST',
      body: JSON.stringify({ name: 'InboxOnly', scopes: ['inbox:read', 'inbox:write'], expiresAt: future }),
    })
    const readOnlyAgent = await json(201, '/auth/agents', {
      method: 'POST',
      body: JSON.stringify({ name: 'ReadOnlyBot', scopes: ['tasks:read'], taskIds: '*', expiresAt: future }),
    })
    const workerAgent = await json(201, '/auth/agents', {
      method: 'POST',
      body: JSON.stringify({
        name: 'QueueWorker',
        scopes: ['tasks:read', 'tasks:write', 'queue:claim', 'queue:report'],
        taskIds: '*',
        expiresAt: future,
      }),
    })
    const revokedAgent = await json(201, '/auth/agents', {
      method: 'POST',
      body: JSON.stringify({
        name: 'RevokedBot',
        scopes: ['tasks:read', 'tasks:write', 'queue:claim'],
        taskIds: '*',
        expiresAt: future,
      }),
    })
    await json(200, `/auth/agents/${revokedAgent.id}/revoke`, { method: 'POST', body: '{}' })

    const item = await json(201, '/inbox', {
      method: 'POST',
      body: JSON.stringify({ title: 'Dispatch item', content: 'Handle queue work', tags: ['ops'] }),
    })

    // 1. Validation rejections (400) — item stays pending, 0 tasks created
    for (const bad of [
      { version: 1, targetKind: 'note', assigneeKind: 'agent', assigneeId: workerAgent.id },
      { version: 1, targetKind: 'note', queueEnabled: true },
      { version: 1, targetKind: 'task', queueEnabled: true },
      { version: 1, targetKind: 'task', assigneeKind: 'owner', assigneeId: workerAgent.id },
      { version: 1, targetKind: 'task', assigneeKind: 'agent' },
      { version: 1, targetKind: 'task', dueDate: '2027-01-01', dueAt: '2027-01-01T10:00:00.000Z' },
      { version: 1, targetKind: 'task', assigneeKind: 'agent', assigneeId: workerAgent.id, queueEnabled: true, queuePolicy: 'manual_only', queueAutoRetry: true },
      { version: 1, targetKind: 'task', assigneeKind: 'agent', assigneeId: workerAgent.id, queueEnabled: true, queueLeaseTtlS: 10 },
      { version: 1, targetKind: 'task', assigneeKind: 'agent', assigneeId: workerAgent.id, queueEnabled: true, queueMaxAttempts: 21 },
    ]) {
      assert.equal((await req(`/inbox/${item.id}/convert`, {
        method: 'POST',
        body: JSON.stringify(bad),
      })).status, 400, JSON.stringify(bad))
    }

    // 2. Missing / revoked / lacking scope agents fail atomically (0 tasks created)
    const missingErr = await json(404, `/inbox/${item.id}/convert`, {
      method: 'POST',
      body: JSON.stringify({ version: 1, targetKind: 'task', assigneeKind: 'agent', assigneeId: 999999 }),
    })
    assert.equal(missingErr.code, 'assignee_unavailable')

    const revokedErr = await json(409, `/inbox/${item.id}/convert`, {
      method: 'POST',
      body: JSON.stringify({ version: 1, targetKind: 'task', assigneeKind: 'agent', assigneeId: revokedAgent.id }),
    })
    assert.equal(revokedErr.code, 'assignee_unavailable')

    const noReadErr = await json(403, `/inbox/${item.id}/convert`, {
      method: 'POST',
      body: JSON.stringify({ version: 1, targetKind: 'task', assigneeKind: 'agent', assigneeId: noTaskAgent.id }),
    })
    assert.equal(noReadErr.code, 'assignee_forbidden')

    const noClaimErr = await json(403, `/inbox/${item.id}/convert`, {
      method: 'POST',
      body: JSON.stringify({
        version: 1,
        targetKind: 'task',
        assigneeKind: 'agent',
        assigneeId: readOnlyAgent.id,
        queueEnabled: true,
      }),
    })
    assert.equal(noClaimErr.code, 'assignee_queue_forbidden')

    assert.equal((await json(200, `/inbox/${item.id}`)).status, 'pending')
    assert.equal(count('tasks'), 0)

    // 3. Manual assignment to read-only Agent (queueEnabled: false) succeeds
    const manualItem = await json(201, '/inbox', {
      method: 'POST',
      body: JSON.stringify({ title: 'Manual readonly task', content: 'Review manually' }),
    })
    const manualConv = await json(200, `/inbox/${manualItem.id}/convert`, {
      method: 'POST',
      headers: { 'idempotency-key': 'manual-assign-1' },
      body: JSON.stringify({
        version: 1,
        targetKind: 'task',
        assigneeKind: 'agent',
        assigneeId: readOnlyAgent.id,
        queueEnabled: false,
      }),
    })
    assert.equal(manualConv.assigneeKind, 'agent')
    assert.equal(manualConv.assigneeId, String(readOnlyAgent.id))
    assert.equal(manualConv.queueEnabled, false)
    assert.equal(manualConv.queueState, 'idle')

    // 4. Audit insert failure rolls back task + project link + inbox item atomically
    sql("CREATE TRIGGER fail_dispatch BEFORE INSERT ON agent_audit WHEN NEW.action='inbox_convert' BEGIN SELECT RAISE(ABORT,'fixture'); END")
    const dispatchPayload = {
      version: 1,
      targetKind: 'task',
      title: 'Atomic queue task',
      content: 'Run check',
      priority: 'high',
      dueDate: '2027-02-01',
      projects: [{ id: proj.id, version: proj.version }],
      assigneeKind: 'agent',
      assigneeId: workerAgent.id,
      queueEnabled: true,
      queuePolicy: 'safe_readonly',
      queueLeaseTtlS: 600,
      queueMaxAttempts: 3,
      queueAutoRetry: true,
    }
    assert.equal((await req(`/inbox/${item.id}/convert`, {
      method: 'POST',
      headers: { 'idempotency-key': 'atomic-dispatch-1' },
      body: JSON.stringify(dispatchPayload),
    })).status, 500)
    sql('DROP TRIGGER fail_dispatch')
    assert.equal((await json(200, `/inbox/${item.id}`)).status, 'pending')
    assert.equal(count('tasks'), 1)
    assert.equal(count('project_links'), 0)

    // 5. Commit atomic dispatch + verify replay idempotency
    const conv = await json(200, `/inbox/${item.id}/convert`, {
      method: 'POST',
      headers: { 'idempotency-key': 'atomic-dispatch-1' },
      body: JSON.stringify(dispatchPayload),
    })
    assert.ok(conv.taskId > 0)
    assert.equal(conv.assigneeKind, 'agent')
    assert.equal(conv.assigneeId, String(workerAgent.id))
    assert.equal(conv.assigneeName, 'QueueWorker')
    assert.equal(conv.queueEnabled, true)
    assert.equal(conv.queueState, 'queued')
    assert.deepEqual(conv.projectIds, [proj.id])

    const replay = await json(200, `/inbox/${item.id}/convert`, {
      method: 'POST',
      headers: { 'idempotency-key': 'atomic-dispatch-1' },
      body: JSON.stringify(dispatchPayload),
    })
    assert.deepEqual(replay, conv)
    assert.equal(count('tasks'), 2)

    const taskDetail = await json(200, `/tasks/${conv.taskId}`)
    assert.equal(taskDetail.sourceKind, 'inbox')
    assert.equal(taskDetail.sourceId, item.id)
    assert.equal(taskDetail.dueDate, '2027-02-01')
    assert.equal(taskDetail.queueEnabled, true)
    assert.equal(taskDetail.queueState, 'queued')
    assert.equal(taskDetail.queuePolicy, 'safe_readonly')
    assert.equal(taskDetail.queueLeaseTtlS, 600)
    assert.equal(taskDetail.queueMaxAttempts, 3)
    assert.equal(taskDetail.queueAutoRetry, true)

    // 6. Owner GET /inbox/:id includes targetTask; restricted Agent does NOT see it
    const ownerItem = await json(200, `/inbox/${item.id}`)
    assert.equal(ownerItem.targetTask.assigneeName, 'QueueWorker')
    assert.equal(ownerItem.targetTask.queueState, 'queued')

    const agItem = await json(201, '/agent/inbox', {
      method: 'POST',
      headers: { 'idempotency-key': 'ag-cap-iso' },
      body: JSON.stringify({ title: 'Agent captured', content: 'Isolation check' }),
    }, noTaskAgent.token)
    await json(200, `/inbox/${agItem.id}/convert`, {
      method: 'POST',
      body: JSON.stringify({
        version: 1,
        targetKind: 'task',
        assigneeKind: 'agent',
        assigneeId: workerAgent.id,
        queueEnabled: true,
      }),
    })
    const agRead = await json(200, `/agent/inbox/${agItem.id}`, {}, noTaskAgent.token)
    assert.equal(agRead.targetTask, undefined)
    assert.equal(agRead.targetId, undefined)

    // 7. Real queue claim -> submit flow and status=doing filter includes undated task
    const avail = await json(200, '/agent/queue/available', {}, workerAgent.token)
    assert.ok(avail.items.some((t: any) => t.id === conv.taskId))
    const claimed = await json(200, '/agent/queue/claim', {
      method: 'POST',
      headers: { 'idempotency-key': 'claim-dispatch-1' },
      body: JSON.stringify({ taskId: conv.taskId, workerId: 'unit-worker-1' }),
    }, workerAgent.token)
    assert.equal(claimed.taskStatus, 'doing')
    assert.equal(claimed.state, 'leased')

    // Also claim the undated task created from agItem
    const agConvTaskId = Number((await json(200, `/inbox/${agItem.id}`)).targetId)
    await json(200, '/agent/queue/claim', {
      method: 'POST',
      headers: { 'idempotency-key': 'claim-undated-1' },
      body: JSON.stringify({ taskId: agConvTaskId, workerId: 'unit-worker-1' }),
    }, workerAgent.token)

    // Create a cancelled task to verify it never shows in status=doing
    const cancelled = await json(201, '/tasks', { method: 'POST', body: JSON.stringify({ title: 'Cancelled task' }) })
    await json(200, `/tasks/${cancelled.id}/cancel`, { method: 'POST', body: JSON.stringify({ version: cancelled.version }) })

    const doingList = await json(200, '/tasks?status=doing')
    assert.ok(doingList.items.some((t: any) => t.id === conv.taskId))
    assert.ok(doingList.items.some((t: any) => t.id === agConvTaskId))
    assert.ok(!doingList.items.some((t: any) => t.id === cancelled.id))

    const submitted = await json(200, `/agent/queue/attempts/${claimed.attemptId}/submit`, {
      method: 'POST',
      headers: { 'idempotency-key': 'submit-dispatch-1' },
      body: JSON.stringify({
        leaseProof: claimed.leaseProof,
        fencingEpoch: claimed.fencingEpoch,
        version: claimed.version,
        taskVersion: claimed.taskVersion,
        summary: 'Completed check',
      }),
    }, workerAgent.token)
    assert.equal(submitted.status, 'in_review')

    const ownerAfterSubmit = await json(200, `/inbox/${item.id}`)
    assert.equal(ownerAfterSubmit.targetTask.status, 'in_review')
    assert.equal(ownerAfterSubmit.targetTask.queueState, 'submitted')
  } finally {
    db.close()
  }
})
