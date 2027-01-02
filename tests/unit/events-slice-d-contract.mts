import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import type { Hono } from 'hono'
import { withAgentSession } from './agent-session.mts'

function runProc(cmd: string, args: string[], opts: { env: NodeJS.ProcessEnv; input?: string; timeout?: number }) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((res, rej) => {
    const child = spawn(cmd, args, { env: opts.env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => { child.kill(); rej(new Error('Process timeout')) }, opts.timeout ?? 15_000)
    child.stdout.on('data', d => { stdout += d.toString() })
    child.stderr.on('data', d => { stderr += d.toString() })
    child.on('error', err => { clearTimeout(timer); rej(err) })
    child.on('close', status => { clearTimeout(timer); res({ status, stdout, stderr }) })
    if (opts.input !== undefined) child.stdin.write(opts.input)
    child.stdin.end()
  })
}

export type SliceDHooks = {
  pg?: boolean
  triggerIncident: (monitorId: number, status: 0 | 1, timeIso: string) => Promise<void>
  createMonitor: (name: string) => Promise<number>
  scanOverdue: (nowIso?: string) => Promise<{ scanned: number; created: number }>
  setRetentionFloor: (seq: number) => Promise<void>
  publishRaw: (input: {
    type: string
    source: string
    sourceKey: string
    resourceKind: string
    resourceId: string
    occurredAt: string
    severity: 'info' | 'warning' | 'critical'
    summary: string
    payload: Record<string, unknown>
  }) => Promise<{ id: number; publishSeq: number; created: boolean }>
}

export async function sliceDContract(
  app: Hono,
  query: (sql: string) => Promise<readonly Record<string, unknown>[]>,
  hooks: SliceDHooks,
) {
  const json = async (res: Response) => {
    const text = await res.text()
    try { return JSON.parse(text) } catch { return { raw: text } }
  }

  // Bootstrap owner session
  let res = await app.request('/api/auth/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'owner-password-123' }),
  })
  assert.ok(res.status === 200 || res.status === 201 || res.status === 409)
  res = await app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'owner-password-123' }),
  })
  assert.equal(res.status, 200)
  const setCookie = res.headers.get('set-cookie') ?? ''
  const cookie = setCookie.split(';')[0]!
  assert.ok(cookie.includes('pb_session='))

  const ownerReq = (path: string, init: RequestInit = {}) =>
    app.request('/api' + path, {
      ...init,
      headers: {
        Cookie: cookie,
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers ?? {}),
      },
    })

  const agentReq = (token: string, path: string, init: RequestInit = {}) =>
    app.request('/api/agent' + path, {
      ...init,
      headers: {
        Authorization: 'Bearer ' + token,
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers ?? {}),
      },
    })

  const expiresAt = new Date(Date.now() + 7 * 86_400_000).toISOString()

  const issue = async (body: Record<string, unknown>) => {
    const r = await ownerReq('/auth/agents', { method: 'POST', body: JSON.stringify({ expiresAt, ...body }) })
    assert.equal(r.status, 201, JSON.stringify(await json(r.clone())))
    return (await json(r)) as { id: number; token: string }
  }

  // 0. Sources contract: all 5 sources supported since Slice E
  const sourcesRes = await ownerReq('/events/sources')
  assert.equal(sourcesRes.status, 200)
  const sourcesBody = (await json(sourcesRes)) as { items: Array<{ source: string; label: string; supported: boolean }> }
  const sourceMap = new Map(sourcesBody.items.map(s => [s.source, s.supported]))
  assert.equal(sourceMap.get('monitor'), true)
  assert.equal(sourceMap.get('task'), true)
  assert.equal(sourcesBody.items.find(s => s.source === 'task')?.label, 'Task events')
  assert.equal(sourceMap.get('backup'), true)
  assert.equal(sourceMap.get('asset'), true)
  assert.equal(sourceMap.get('host'), true)

  // 1. Monitor 3 consecutive down heartbeats -> 1 opened; recovery -> 1 closed
  const monId = await hooks.createMonitor('Primary API')
  await hooks.triggerIncident(monId, 0, '2026-12-28T01:00:00.000Z')
  await hooks.triggerIncident(monId, 0, '2026-12-28T01:01:00.000Z')
  await hooks.triggerIncident(monId, 0, '2026-12-28T01:02:00.000Z')

  let evList = (await json(await ownerReq('/events?source=monitor'))) as { items: Array<Record<string, any>> }
  assert.equal(evList.items.length, 1, '3 consecutive downs must emit exactly 1 opened event')
  const openedEv = evList.items[0]!
  assert.equal(openedEv.type, 'monitor.incident.opened')

  await hooks.triggerIncident(monId, 1, '2026-12-28T01:05:00.000Z')
  evList = (await json(await ownerReq('/events?source=monitor'))) as { items: Array<Record<string, any>> }
  assert.equal(evList.items.length, 2, 'recovery must emit 1 separate closed event')
  assert.ok(evList.items.some(e => e.type === 'monitor.incident.closed'))

  // Owner handling: ack -> resolve -> revert requires reason -> stale version 409; never mutates event facts
  let hRes = await ownerReq(`/events/${openedEv.id}/handling`, {
    method: 'POST',
    body: JSON.stringify({ version: 1, status: 'acknowledged', reason: 'Investigating' }),
  })
  assert.equal(hRes.status, 200)
  const hAck = (await json(hRes)) as { version: number; status: string }
  assert.equal(hAck.version, 2)
  assert.equal(hAck.status, 'acknowledged')

  // Stale version -> 409
  hRes = await ownerReq(`/events/${openedEv.id}/handling`, {
    method: 'POST',
    body: JSON.stringify({ version: 1, status: 'resolved', reason: 'old' }),
  })
  assert.equal(hRes.status, 409)

  // Revert without reason -> 400
  hRes = await ownerReq(`/events/${openedEv.id}/handling`, {
    method: 'POST',
    body: JSON.stringify({ version: 2, status: 'new', reason: '' }),
  })
  assert.equal(hRes.status, 400)

  // Resolve ok
  hRes = await ownerReq(`/events/${openedEv.id}/handling`, {
    method: 'POST',
    body: JSON.stringify({ version: 2, status: 'resolved', reason: 'Fixed' }),
  })
  assert.equal(hRes.status, 200)
  const evDetail = (await json(await ownerReq(`/events/${openedEv.id}`))) as Record<string, any>
  assert.equal(evDetail.summary, openedEv.summary)
  assert.equal(evDetail.type, 'monitor.incident.opened')
  assert.equal(evDetail.handling.status, 'resolved')

  // 2. Task overdue scan: Shanghai calendar day boundary, ignores done/cancelled/no-deadline, dedup, postpone bumps revision
  const makeTask = async (body: Record<string, unknown>) => {
    const r = await ownerReq('/tasks', { method: 'POST', body: JSON.stringify(body) })
    assert.equal(r.status, 201, JSON.stringify(await json(r.clone())))
    return (await json(r)) as { id: number; version: number }
  }
  const tOverdue = await makeTask({ title: 'Overdue Task', dueDate: '2026-12-27', priority: 'high' })
  const tToday = await makeTask({ title: 'Due Today SH', dueDate: '2026-12-28' })
  const tNoDue = await makeTask({ title: 'No Due' })
  const tDone = await makeTask({ title: 'Already Done', dueDate: '2026-12-20' })
  await ownerReq(`/tasks/${tDone.id}/approve`, { method: 'POST', body: JSON.stringify({ version: tDone.version }) })
  const tCancelled = await makeTask({ title: 'Cancelled', dueDate: '2026-12-20' })
  await ownerReq(`/tasks/${tCancelled.id}/cancel`, { method: 'POST', body: JSON.stringify({ version: tCancelled.version }) })

  // 2026-12-28T10:00:00+08:00 -> Shanghai day is 2026-12-28
  const scan1 = await hooks.scanOverdue('2026-12-28T02:00:00.000Z')
  assert.equal(scan1.created, 1)
  const scan2 = await hooks.scanOverdue('2026-12-28T02:05:00.000Z')
  assert.equal(scan2.created, 0, 'repeated scan on same deadline revision must be idempotent')

  // Postpone dueDate -> deadline_revision increments, old overdue doesn't re-trigger, new overdue triggers
  const tDetail1 = (await json(await ownerReq(`/tasks/${tOverdue.id}`))) as { version: number }
  const patchRes = await ownerReq(`/tasks/${tOverdue.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ version: tDetail1.version, dueDate: '2026-12-30' }),
  })
  assert.equal(patchRes.status, 200)
  const revRow = await query(`SELECT deadline_revision FROM tasks WHERE id=${tOverdue.id}`)
  assert.equal(Number(revRow[0].deadline_revision), 2)

  // Still 2026-12-28 -> postponed task not overdue
  assert.equal((await hooks.scanOverdue('2026-12-28T03:00:00.000Z')).created, 0)
  // Advance to 2026-12-31 -> new deadline triggers! (and tToday also triggers)
  const scan3 = await hooks.scanOverdue('2026-12-31T02:00:00.000Z')
  assert.equal(scan3.created, 2)
  assert.ok(tNoDue.id > 0 && tToday.id > 0)

  // 3. Late-arriving event (occurred_at earlier than prior event, committed later)
  const lateEv = await hooks.publishRaw({
    type: 'monitor.incident.opened',
    source: 'monitor',
    sourceKey: 'monitor:incident:99999:opened',
    resourceKind: 'monitor',
    resourceId: String(monId),
    occurredAt: '2026-01-01T00:00:00.000Z',
    severity: 'warning',
    summary: 'Late arriving incident',
    payload: { incidentId: 99999, monitorId: monId },
  })
  assert.ok(lateEv.created)

  // 4. Issue agents for permissions, subscriptions, ACK, and task conversion
  const aFull = await issue({
    name: 'events-full',
    scopes: ['events:read', 'events:ack', 'monitors:read', 'tasks:read', 'tasks:write'],
    taskIds: [tOverdue.id],
  })
  const aNoMon = await issue({
    name: 'events-no-mon',
    scopes: ['events:read', 'events:ack'],
  })
  const aReadOnly = await issue({
    name: 'events-readonly',
    scopes: ['events:read', 'monitors:read'],
  })
  const legacy = await issue({
    name: 'legacy',
    scopes: ['notes:read'],
  })

  // Owner endpoint rejects agent Bearer -> 403
  assert.equal((await app.request('/api/events', { headers: { Authorization: 'Bearer ' + aFull.token } })).status, 403)
  // Legacy without events:read -> 403
  assert.equal((await agentReq(legacy.token, '/events')).status, 403)

  // Zero-leakage: aNoMon cannot see monitor or task events
  const noMonList = (await json(await agentReq(aNoMon.token, '/events'))) as { items: unknown[] }
  assert.equal(noMonList.items.length, 0)
  assert.equal((await agentReq(aNoMon.token, `/events/${openedEv.id}`)).status, 404)

  // Two independent subscriptions: subNow skips history, subEarliest replays history
  const subNow = (await json(await agentReq(aFull.token, '/subscriptions', {
    method: 'POST',
    body: JSON.stringify({ name: 'now-sub' }),
  }))) as { id: number; ackedSeq: number; latestSeq: number }
  assert.equal(subNow.ackedSeq, subNow.latestSeq)
  const pullNowEmpty = (await json(await agentReq(aFull.token, `/subscriptions/${subNow.id}/events`))) as { items: unknown[] }
  assert.equal(pullNowEmpty.items.length, 0)

  const subEarliest = (await json(await agentReq(aFull.token, '/subscriptions', {
    method: 'POST',
    body: JSON.stringify({ name: 'earliest-sub', startMode: 'earliest' }),
  }))) as { id: number; ackedSeq: number }
  assert.equal(subEarliest.ackedSeq, 0)
  const pullEarliest = (await json(await agentReq(aFull.token, `/subscriptions/${subEarliest.id}/events?limit=50`))) as {
    items: Array<{ id: number; publishSeq: number; summary: string }>
    deliveredSeq: number
  }
  assert.ok(pullEarliest.items.some(e => e.id === lateEv.id), 'late-arriving event must appear in incremental pull')
  assert.ok(pullEarliest.items.some(e => e.id === openedEv.id))
  // Verify publish_seq strictly ascending
  for (let i = 1; i < pullEarliest.items.length; i++) {
    assert.ok(pullEarliest.items[i]!.publishSeq > pullEarliest.items[i - 1]!.publishSeq)
  }

  // Forbid ACK beyond delivered_seq
  const badAck = await agentReq(aFull.token, `/subscriptions/${subEarliest.id}/ack`, {
    method: 'POST',
    body: JSON.stringify({ seq: pullEarliest.deliveredSeq + 100 }),
  })
  assert.equal(badAck.status, 409)

  // Forbid cross-identity ACK (404)
  const crossAck = await agentReq(aNoMon.token, `/subscriptions/${subEarliest.id}/ack`, {
    method: 'POST',
    body: JSON.stringify({ seq: 1 }),
  })
  assert.equal(crossAck.status, 404)

  // Valid ACK on subEarliest does not affect subNow or owner handling
  const goodAck = await agentReq(aFull.token, `/subscriptions/${subEarliest.id}/ack`, {
    method: 'POST',
    body: JSON.stringify({ seq: pullEarliest.deliveredSeq }),
  })
  assert.equal(goodAck.status, 200)

  // Event -> Task conversion: missing tasks:write -> 403
  assert.equal((await agentReq(aReadOnly.token, `/events/${openedEv.id}/tasks`, {
    method: 'POST',
    body: JSON.stringify({}),
  })).status, 403)

  // Concurrent convert-to-task by same agent -> strictly 1 task created
  const [c1, c2] = await Promise.all([
    agentReq(aFull.token, `/events/${openedEv.id}/tasks`, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'conv-race-1' },
      body: JSON.stringify({ priority: 'high' }),
    }),
    agentReq(aFull.token, `/events/${openedEv.id}/tasks`, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'conv-race-2' },
      body: JSON.stringify({ priority: 'high' }),
    }),
  ])
  assert.ok([200, 201].includes(c1.status))
  assert.ok([200, 201].includes(c2.status))
  const cr1 = (await json(c1)) as { task: { id: number }; link: { dedupKey: string } }
  const cr2 = (await json(c2)) as { task: { id: number }; link: { dedupKey: string } }
  assert.equal(cr1.task.id, cr2.task.id, 'concurrent event-to-task conversion must create only 1 task')

  const eventRef = { kind: 'event', id: openedEv.id }
  const taskRef = { kind: 'task', id: cr1.task.id }
  const extra = await ownerReq('/relations',{ method: 'POST',
    body: JSON.stringify({ fromRef: eventRef, toRef: taskRef, relationType: 'references' }) })
  assert.equal(extra.status,201)
  const manual = await extra.json() as { id: number; version: number }
  assert.equal((await ownerReq('/relations/' + manual.id + '?version=' + manual.version,{ method: 'DELETE' })).status,200)
  for (const [root,other] of [[eventRef,taskRef],[taskRef,eventRef]]) {
    const page = await (await ownerReq('/relations?kind=' + root.kind + '&id=' + root.id)).json() as {
      items: { relationship: string; stableRef: unknown }[]
    }
    assert.deepEqual(page.items.filter(i => i.relationship === 'eventTask').map(i => i.stableRef),[other])
  }

  // Bidirectional trace: task detail has sourceEvents, event detail has linkedTasks
  const taskAfter = (await json(await agentReq(aFull.token, `/tasks/${cr1.task.id}`))) as { sourceEvents: Array<{ id: number }> }
  assert.ok(taskAfter.sourceEvents.some(e => e.id === openedEv.id))
  const evAfter = (await json(await agentReq(aFull.token, `/events/${openedEv.id}`))) as { linkedTasks: Array<{ taskId: number }> }
  assert.ok(evAfter.linkedTasks.some(l => l.taskId === cr1.task.id))

  // Filter change -> 409 CURSOR_REBUILD_REQUIRED -> explicit reset restores normal
  // Oversized afterSeq -> 400 (cannot bypass delivered_seq gate)
  const badAfter = await agentReq(aFull.token, `/subscriptions/${subEarliest.id}/events?afterSeq=999999`)
  assert.equal(badAfter.status, 400)

  const updSub = await agentReq(aFull.token, `/subscriptions/${subNow.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ sources: ['monitor'] }),
  })
  assert.equal(updSub.status, 200)
  const rebuildRes = await agentReq(aFull.token, `/subscriptions/${subNow.id}/events`)
  assert.equal(rebuildRes.status, 409)
  const rebuildBody = (await json(rebuildRes)) as { code: string; reason: string; earliestSeq: number }
  assert.equal(rebuildBody.code, 'CURSOR_REBUILD_REQUIRED')
  assert.equal(rebuildBody.reason, 'filter_changed')
  assert.equal(typeof rebuildBody.earliestSeq, 'number')

  // ACK during filter drift -> 409 CURSOR_REBUILD_REQUIRED with earliestSeq
  const filterAck = await agentReq(aFull.token, `/subscriptions/${subNow.id}/ack`, {
    method: 'POST',
    body: JSON.stringify({ seq: 0 }),
  })
  assert.equal(filterAck.status, 409)
  assert.equal(((await json(filterAck)) as { code: string }).code, 'CURSOR_REBUILD_REQUIRED')

  const resetRes = await agentReq(aFull.token, `/subscriptions/${subNow.id}/reset`, {
    method: 'POST',
    body: JSON.stringify({ startMode: 'now' }),
  })
  assert.equal(resetRes.status, 200)
  assert.equal((await agentReq(aFull.token, `/subscriptions/${subNow.id}/events`)).status, 200)

  // Authz version change -> 409 CURSOR_REBUILD_REQUIRED on both pull and ack
  const updAgent = await ownerReq(`/auth/agents/${aFull.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ scopes: ['events:read', 'events:ack', 'monitors:read', 'tasks:read', 'tasks:write'], taskIds: [tOverdue.id, tToday.id] }),
  })
  assert.equal(updAgent.status, 200)
  const authzRebuild = await agentReq(aFull.token, `/subscriptions/${subNow.id}/events`)
  assert.equal(authzRebuild.status, 409)
  assert.equal(((await json(authzRebuild)) as { code: string; reason: string }).reason, 'authz_changed')
  const authzAck = await agentReq(aFull.token, `/subscriptions/${subNow.id}/ack`, {
    method: 'POST',
    body: JSON.stringify({ seq: 0 }),
  })
  assert.equal(authzAck.status, 409)
  assert.equal(((await json(authzAck)) as { code: string; reason: string }).reason, 'authz_changed')

  // P1-3 regression: narrow monitors:read -> replay of convert-to-task with same Idempotency-Key must return 404 (zero leakage)
  const narrowAgent = await ownerReq(`/auth/agents/${aFull.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ scopes: ['events:read', 'events:ack', 'tasks:read', 'tasks:write'], taskIds: [tOverdue.id, tToday.id] }),
  })
  assert.equal(narrowAgent.status, 200)
  const replayAfterRevoke = await agentReq(aFull.token, `/events/${openedEv.id}/tasks`, {
    method: 'POST',
    headers: { 'Idempotency-Key': 'conv-race-1' },
    body: JSON.stringify({ priority: 'high' }),
  })
  assert.equal(replayAfterRevoke.status, 404)

  // Retention floor -> 409 CURSOR_REBUILD_REQUIRED on both pull and ack
  await agentReq(aFull.token, `/subscriptions/${subEarliest.id}/reset`, {
    method: 'POST',
    body: JSON.stringify({ startMode: 'earliest' }),
  })
  await hooks.setRetentionFloor(2)
  const retRebuild = await agentReq(aFull.token, `/subscriptions/${subEarliest.id}/events`)
  assert.equal(retRebuild.status, 409)
  const retBody = (await json(retRebuild)) as { code: string; reason: string; earliestSeq: number }
  assert.equal(retBody.reason, 'retention_expired')
  assert.equal(retBody.earliestSeq, 2)
  const retAck = await agentReq(aFull.token, `/subscriptions/${subEarliest.id}/ack`, {
    method: 'POST',
    body: JSON.stringify({ seq: 0 }),
  })
  assert.equal(retAck.status, 409)
  assert.equal(((await json(retAck)) as { code: string; reason: string }).reason, 'retention_expired')

  // 全程在同一 MCP 会话自助配置，夹具经实际发布事务入库。
  const consumer = await issue({ name: 'consumer', scopes: ['events:read', 'events:ack', 'monitors:read'] })
  await withAgentSession(app, consumer.token, async ({ cli, rpc, call }) => {
    const discover = async () => (await rpc('tools/list')).result.tools.map((t: any) => t.name)
    const tools = (await rpc('tools/list')).result.tools
    const tool = (name: string) => tools.find((t: any) => t.name === name)
    assert.equal(tool('event_sub_list')?.annotations.readOnlyHint, true)
    assert.equal(tool('event_sub_create').annotations.readOnlyHint, false)
    assert.equal(tool('event_sub_reset').annotations.readOnlyHint, false)
    assert.match(tool('event_sub_reset').description, /skip.*duplicate/i)
    assert.deepEqual(tool('event_sub_reset').inputSchema.required, ['id','startMode'])
    assert.deepEqual((await call('event_sub_list')).items, [])
    await call('event_sub_reset', { id: subNow.id, startMode: 'now' }, 'http_404')
    const sub = await call('event_sub_create', { name: 'watch', sources: ['monitor'],
      types: ['monitor.incident.opened'], severities: ['warning'], startMode: 'now' })
    assert.deepEqual((await call('event_sub_list')).items, [sub])
    const { id } = sub
    const message = await hooks.publishRaw({
      type: 'monitor.incident.opened', source: 'monitor', sourceKey: 'monitor:incident:mcp',
      resourceKind: 'monitor', resourceId: String(monId), occurredAt: new Date().toISOString(),
      severity: 'warning', summary: 'MCP test message', payload: { monitorId: monId },
    })
    assert.ok(message.created)
    for (const args of [{ id }, { id, startMode: 'from_seq' }, { id, startMode: 'now', fromSeq: 0 }]) {
      assert.equal((await rpc('tools/call', { name: 'event_sub_reset', arguments: args })).error.code, -32602)
    }
    for (const args of [{ sources: ['unknown'] }, { severities: ['bad'] }, { startMode: 'from_seq' }, { fromSeq: 0 }]) {
      assert.equal((await rpc('tools/call', { name: 'event_sub_create', arguments: args })).error.code, -32602)
    }
    for (const startMode of [undefined, null, ['now']]) {
      const rejected = await agentReq(consumer.token, '/subscriptions/' + id + '/reset', {
        method: 'POST', body: JSON.stringify({ startMode }),
      })
      assert.equal(rejected.status, 400)
    }
    const pull = () => call('event_pull', { id })
    const { items } = await pull()
    assert.deepEqual(items.map((e: any) => e.id), [message.id])
    const seq = items[0].publishSeq
    assert.equal((await call('event_ack', { id, seq })).ackedSeq, seq)
    assert.deepEqual((await pull()).items, [])
    const reset = await call('event_sub_reset', { id, startMode: 'from_seq', fromSeq: sub.ackedSeq })
    assert.equal(reset.ackedSeq, sub.ackedSeq)
    assert.deepEqual((await pull()).items, items)
    const command = ['events','subscriptions','reset','--subscription',String(id)]
    const missingMode = await cli(...command)
    assert.equal(missingMode.code, 2)
    assert.match(JSON.parse(missingMode.err).message, /skip.*duplicate/i)
    assert.equal((await cli(...command, '--start-mode','from_seq')).code, 2)
    assert.equal((await cli(...command, '--start-mode','earliest','--from-seq','1')).code, 2)
    assert.equal(JSON.parse((await cli('events','subscriptions','list')).out).items[0].id, id)
    assert.equal(JSON.parse((await cli(...command,'--start-mode','now')).out).ackedSeq, seq)
    const patch = async (scopes: string[]) => {
      const response = await ownerReq('/auth/agents/' + consumer.id, { method: 'PATCH', body: JSON.stringify({ scopes }) })
      assert.equal(response.status, 200)
    }
    await patch(['events:read'])
    assert.ok(!(await discover()).includes('event_ack'))
    await call('event_ack', { id, seq }, 'http_403')
    await call('event_pull', { id }, 'http_409')
    await call('event_sub_reset', { id, startMode: 'earliest' })
    assert.deepEqual((await pull()).items, [])
    await patch(['notes:read'])
    assert.ok(!(await discover()).some((name: string) => name.startsWith('event_')))
    await call('event_sub_create', {}, 'http_403')
    await call('event_sub_list', {}, 'http_403')
    await call('event_sub_reset', { id, startMode: 'now' }, 'http_403')
    assert.equal((await ownerReq('/auth/agents/' + consumer.id + '/revoke', { method: 'POST', body: '{}' })).status, 200)
    assert.equal((await rpc('tools/list')).error.code, -32603)
    await call('event_sub_list', {}, 'http_401')
    await call('relation_list', { kind: 'project', id: 1 }, 'http_401')
    await call('task_list', { q: 'test' }, 'http_401')
  })
  // 已删除来源：只保留事件定位与处置，历史标题和成果引用不得随摘要、载荷或 sourceRef 返回。
  const removed = await hooks.publishRaw({
    type: 'task.overdue', source: 'task', resourceKind: 'task', resourceId: String(tToday.id),
    sourceKey: `task:overdue:${tToday.id}:r2:overdue`, occurredAt: new Date().toISOString(),
    severity: 'warning', summary: 'Task overdue: private-title',
    payload: { title: 'private-title', resultNoteId: 654321, description: 'private-body' },
  })
  assert.equal((await agentReq(aFull.token, '/events/' + removed.id)).status, 200)
  await query(`DELETE FROM tasks WHERE id=${tToday.id}`)
  const hidden = await json(await ownerReq('/events/' + removed.id))
  assert.deepEqual(hidden.sourceTask, { available: false })
  assert.equal(hidden.laterEvents, undefined)
  assert.doesNotMatch(JSON.stringify(hidden), /private-|654321/)
  assert.deepEqual((await json(await ownerReq('/events?type=task.overdue&limit=1'))).items[0].sourceTask, hidden.sourceTask)
  assert.equal((await agentReq(aFull.token, '/events/' + removed.id)).status, 404)
  const followUp = await ownerReq(`/events/${removed.id}/convert-to-task`, { method: 'POST', body: '{}' })
  assert.equal(followUp.status, 201)
  assert.doesNotMatch(await followUp.text(), /private-|654321/)
  return { legacy, aFull, openedEv, lateEv, convertedTaskId: cr1.task.id }
}

export async function runCliAndMcpSubprocessSmoke(baseUrl: string, token: string, subId: number) {
  const dir = process.env.TEST_BUNDLED_CLIENTS === '1' ? 'dist' : 'tools'
  const cliPath = resolve(process.cwd(), dir, 'pinfolio.mjs')
  const mcpPath = resolve(process.cwd(), dir, 'pinfolio-mcp.mjs')
  const env = { ...process.env, PINFOLIO_URL: baseUrl, PINFOLIO_TOKEN: token }

  const cliList = await runProc(process.execPath, [cliPath, 'events', 'list', '--limit', '5'], { env, timeout: 15_000 })
  assert.equal(cliList.status, 0, cliList.stderr + cliList.stdout)
  const listOut = JSON.parse(cliList.stdout.trim())
  assert.ok(Array.isArray(listOut.items))

  const cliPull = await runProc(process.execPath, [cliPath, 'events', 'pull', '--subscription', String(subId), '--limit', '5'], { env, timeout: 15_000 })
  assert.ok([0, 4].includes(cliPull.status ?? -1), cliPull.stderr + cliPull.stdout)

  const mcpInput = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'event_list', arguments: { limit: 2 } } }),
  ].join('\n') + '\n'
  const mcpRes = await runProc(process.execPath, [mcpPath], { env, input: mcpInput, timeout: 15_000 })
  assert.equal(mcpRes.status, 0, mcpRes.stderr + mcpRes.stdout)
  const lines = mcpRes.stdout.trim().split('\n').map(l => JSON.parse(l))
  const toolsMsg = lines.find(l => l.id === 2)
  const names = toolsMsg.result.tools.map((t: { name: string }) => t.name)
  assert.ok(names.includes('event_list'))
  assert.ok(names.includes('event_get'))
  assert.ok(names.includes('event_pull'))
  assert.ok(names.includes('event_ack'))
  const callMsg = lines.find(l => l.id === 3)
  assert.equal(callMsg.result.isError, false)
}
