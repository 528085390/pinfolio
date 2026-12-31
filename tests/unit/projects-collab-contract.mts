import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { withAgentSession } from './agent-session.mts'
import type { Hono } from 'hono'
import { hashToken } from '../../server/contexts/identity/domain/tokens.js'

const DAY = 86_400_000

async function json(res: Response) {
  const body = await res.json() as Record<string, any>
  return { status: res.status, body }
}

export async function sliceCContract(
  app: Hono,
  query: (sql: string) => Promise<readonly Record<string, unknown>[]>,
  opts: { pg?: boolean; seedService?: (id: string, name: string) => Promise<void>; seedHost?: (id: string, label: string) => Promise<void> } = {},
) {
  const ownerSession = 'sess-' + randomUUID()
  const now = Date.now()
  const exp = now + DAY
  const ts = opts.pg
    ? `'${new Date(now).toISOString()}','${new Date(now).toISOString()}','${new Date(exp).toISOString()}'`
    : `'${new Date(now).toISOString()}','${new Date(now).toISOString()}','${new Date(exp).toISOString()}'`
  await query(`INSERT INTO sessions(id,token_hash,created_at,last_seen_at,expires_at)
    VALUES ('${ownerSession}','${hashToken(ownerSession)}',${ts})`)

  const cookie = `pb_session=${ownerSession}`
  const ownerReq = (method: string, path: string, data?: unknown, headers: Record<string, string> = {}) =>
    app.request('/api' + path, {
      method,
      headers: {
        cookie,
        ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: data !== undefined ? JSON.stringify(data) : undefined,
    })

  const agentReq = (token: string, method: string, path: string, data?: unknown, headers: Record<string, string> = {}) =>
    app.request('/api/agent' + path, {
      method,
      headers: {
        Authorization: 'Bearer ' + token,
        ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: data !== undefined ? JSON.stringify(data) : undefined,
    })

  // Seed 6 resource kinds
  const noteAllowed = (await json(await ownerReq('POST', '/notes', { content: 'Allowed alpha note #sharedtag' }))).body
  const noteHidden = (await json(await ownerReq('POST', '/notes', { content: 'SECRET_HIDDEN_NOTE #sharedtag' }))).body
  const noteDangling = (await json(await ownerReq('POST', '/notes', { content: 'TEMP_DANGLING_NOTE' }))).body

  const taskAllowed = (await json(await ownerReq('POST', '/tasks', { title: 'Allowed Task Alpha' }))).body
  const taskHidden = (await json(await ownerReq('POST', '/tasks', { title: 'SECRET_HIDDEN_TASK' }))).body
  const taskDep = (await json(await ownerReq('POST', '/tasks', { title: 'Dependent Task' }))).body

  const assetRes = await json(await ownerReq('POST', '/assets', { name: 'SECRET_ASSET_ALPHA', kind: 'device', tags: ['sharedtag'] }))
  assert.equal(assetRes.status, 201, JSON.stringify(assetRes.body))
  const assetId = assetRes.body.id

  const monRes = await query(
    `INSERT INTO monitors(name,type,url,interval,active,created_at,updated_at)
     VALUES ('SECRET_MONITOR_ALPHA','http','https://example.test',60,${opts.pg ? 'TRUE' : '1'},'${new Date(now).toISOString()}','${new Date(now).toISOString()}') RETURNING id`,
  )
  const monitorId = Number(monRes[0].id)

  const serviceId = 'svc-alpha'
  const hostId = 'host-alpha'
  if (opts.seedService) await opts.seedService(serviceId, 'SECRET_SERVICE_ALPHA')
  else await query(`INSERT INTO services(id,name,kind,summary,updated_at) VALUES ('${serviceId}','SECRET_SERVICE_ALPHA','service','','${new Date(now).toISOString()}')`)
  if (opts.seedHost) await opts.seedHost(hostId, 'SECRET_HOST_ALPHA')
  else await query(`INSERT INTO host_configs(id,label) VALUES ('${hostId}','SECRET_HOST_ALPHA')`)

  // 1. Create two projects + test optimistic locking + archive/restore
  const p1Res = await json(await ownerReq('POST', '/projects', { name: 'Project Alpha', description: 'Main workspace' }))
  assert.equal(p1Res.status, 201)
  const p1 = p1Res.body
  const p2 = (await json(await ownerReq('POST', '/projects', { name: 'Project Beta', description: 'Hidden project' }))).body

  // 所有者的候选列表只读，六类共用字面搜索，不泄露正文或其他字段。
  const candidates = (kind: string, q: string) => ownerReq('GET', '/projects/' + p1.id +
    '/candidates?kind=' + kind + '&q=' + encodeURIComponent(q))
  for (const [kind, id] of [
    ['note', noteAllowed.id], ['task', taskAllowed.id], ['asset', assetId], ['monitor', monitorId],
    ['service', serviceId], ['host', hostId],
  ] as const) {
    const result = await json(await candidates(kind, 'ALpha'))
    assert.equal(result.status, 200, JSON.stringify(result.body))
    const match = result.body.items.find((item: any) => item.resourceId === String(id))
    assert.ok(match?.title && match.status, kind)
    assert.deepEqual(Object.keys(match).sort(), ['resourceId', 'status', 'title'])
  }
  assert.equal((await candidates('mail', '')).status, 400)
  assert.equal((await candidates('note', 'a'.repeat(201))).status, 400)
  assert.deepEqual((await json(await candidates('task', '%'))).body.items, [])
  assert.equal((await json(await ownerReq('GET', '/projects/' + p1.id))).body.links.length, 0)

  // Stale version update -> 409
  const stale = await ownerReq('PATCH', `/projects/${p1.id}`, { name: 'Stale', version: 999 })
  assert.equal(stale.status, 409)
  const upd = await json(await ownerReq('PATCH', `/projects/${p1.id}`, { name: 'Project Alpha v2', version: p1.version }))
  assert.equal(upd.status, 200)
  assert.equal(upd.body.version, 2)

  // Link non-existent resource -> 404
  assert.equal((await ownerReq('POST', `/projects/${p1.id}/links`, { kind: 'note', id: 999999 })).status, 404)
  assert.equal((await ownerReq('POST', `/projects/${p1.id}/links`, { kind: 'task', id: 999999 })).status, 404)

  // Link all 6 resource kinds to Project Alpha
  for (const [kind, id] of [
    ['note', noteAllowed.id],
    ['note', noteHidden.id],
    ['note', noteDangling.id],
    ['task', taskAllowed.id],
    ['task', taskHidden.id],
    ['asset', assetId],
    ['monitor', monitorId],
    ['service', serviceId],
    ['host', hostId],
  ] as const) {
    const r = await json(await ownerReq('POST', `/projects/${p1.id}/links`, { kind, id }))
    assert.equal(r.status, 201, `link ${kind}:${id} failed: ${JSON.stringify(r.body)}`)
  }

  assert.deepEqual((await json(await candidates('task', 'ALpha'))).body.items, [])
  assert.deepEqual((await json(await candidates('note', 'ALpha'))).body.items, [])

  // 项目归属直接双向读取，任务外键和链接只能显示一次。
  const related = async (kind: string, id: string | number, extra = '') => {
    const result = await json(await ownerReq('GET', '/relations?kind=' + kind + '&id=' + id + extra))
    assert.equal(result.status, 200, JSON.stringify(result.body))
    return result.body
  }
  const firstLinks = await related('project', p1.id, '&limit=2')
  assert.equal(firstLinks.nextCursor, '2')
  assert.equal((await related('project', p1.id, '&cursor=2')).items.length, 7)
  for (const [kind, id] of [['note',noteAllowed.id],['service',serviceId],['task',taskAllowed.id]] as const) {
    const reverse = await related(kind,id,'&direction=in')
    assert.equal(reverse.items.length, 1)
    assert.deepEqual(reverse.items[0].stableRef, { kind: 'project', id: p1.id })
    assert.equal(reverse.items[0].relationship, 'membership')
  }

  // Duplicate link is idempotent (created: false)
  const dup = await json(await ownerReq('POST', `/projects/${p1.id}/links`, { kind: 'note', id: noteAllowed.id }))
  assert.equal(dup.status, 201)
  assert.equal(dup.body.created, false)

  // Tag-based suggestion is read-only & never auto-links
  const noteSuggested = (await json(await ownerReq('POST', '/notes', { content: 'Candidate note #sharedtag' }))).body
  const sugg = await json(await ownerReq('GET', `/projects/${p1.id}/suggestions?tag=sharedtag`))
  assert.equal(sugg.status, 200)
  assert.ok((sugg.body as Array<{ resourceId: string }>).some(s => s.resourceId === String(noteSuggested.id)))

  const fromRef = { kind: 'note', id: noteAllowed.id }
  const toRef = { kind: 'service', id: serviceId }
  const link = { fromRef, toRef, relationType: 'related' }
  const add = async (data: unknown, key = randomUUID()) => json(await ownerReq('POST','/relations',data,{ 'Idempotency-Key': key }))
  const receipt = randomUUID()
  const [forward, backward] = await Promise.all([add(link,receipt),add({ ...link,fromRef: toRef,toRef: fromRef })])
  assert.equal(forward.status,201)
  assert.deepEqual(forward.body,backward.body)
  assert.deepEqual(forward.body.fromRef,fromRef)
  assert.equal((await add({ ...link, relationType: 'references' },receipt)).status,409)
  assert.equal((await add({ ...link, toRef: fromRef })).status,400)
  assert.equal((await add({ ...link, toRef: { kind: 'note', id: 909090 } })).status,404)
  assert.equal((await ownerReq('GET','/relations/candidates?kind=service&q=alpha')).status,200)
  assert.equal((await ownerReq('GET','/relations/candidates?kind=unknown')).status,400)
  assert.equal((await related('service',serviceId)).items.filter((x: any) => x.edge).length,1)
  const removeEdge = (version: number) => ownerReq('DELETE','/relations/' + forward.body.id,{ version })
  assert.equal((await removeEdge(99)).status,409)
  assert.equal((await removeEdge(forward.body.version)).status,200)
  assert.deepEqual((await add(link,receipt)).body,forward.body)
  assert.equal((await related('service',serviceId)).items.length,1)
  const docs = await add({ ...link,relationType: 'documents' })
  assert.equal(docs.status,201)
  assert.deepEqual((await related('service',serviceId,'&direction=in')).items[0].stableRef,fromRef)
  assert.equal((await add({ ...link, toRef: { kind: 'note', id: noteDangling.id } })).status,201)
  const failedSave = await ownerReq('PATCH','/notes/' + noteAllowed.id, { version: 999, content: '[[task:1]]' })
  assert.equal(failedSave.status,409)
  assert.equal((await related('note',noteAllowed.id)).items.length,3)

  // Delete dangling note -> owner sees unavailable placeholder
  await ownerReq('DELETE', `/notes/${noteDangling.id}`)
  const lost = (await related('note',noteAllowed.id)).items.find((x: any) => x.relationship === 'related')
  assert.equal(lost.title,null)
  assert.equal(lost.status,'unavailable')
  const ownerDetail = await json(await ownerReq('GET', `/projects/${p1.id}`))
  assert.equal(ownerDetail.status, 200)
  assert.ok(ownerDetail.body.links.some((l: any) => l.resourceId === String(noteDangling.id) && l.status === 'unavailable'))

  // Cross-project dependency invariant: taskDep depends on taskAllowed (in p1)
  // First link taskDep to p2, then try adding dependency across projects (must fail)
  await ownerReq('POST', `/projects/${p2.id}/links`, { kind: 'task', id: taskDep.id })
  const crossDep = await ownerReq('POST', `/tasks/${taskDep.id}/dependencies`, { dependsOnTaskId: taskAllowed.id })
  assert.ok(crossDep.status === 404 || crossDep.status === 409)

  // Unlink taskAllowed from p1 while it has NO deps -> works, source task still exists!
  const taskLink = ownerDetail.body.links.find((l: any) => l.kind === 'task' && l.resourceId === String(taskAllowed.id))
  const unlinked = await ownerReq('DELETE', `/projects/${p1.id}/links/${taskLink.id}`)
  assert.equal(unlinked.status, 200)
  assert.equal((await ownerReq('GET', `/tasks/${taskAllowed.id}`)).status, 200)
  // Re-link taskAllowed to p1
  assert.equal((await ownerReq('POST', `/projects/${p1.id}/links`, { kind: 'task', id: taskAllowed.id })).status, 201)

  // 2. Issue legacy token (no projects:read) & restricted project token
  const futureIso = new Date(Date.now() + DAY).toISOString()
  const legacy = (await json(await ownerReq('POST', '/auth/agents', {
    name: 'Legacy Agent',
    scopes: ['notes:read'],
    noteIds: [noteAllowed.id],
    expiresAt: futureIso,
  }))).body
  assert.equal((await agentReq(legacy.token, 'GET', '/projects')).status, 403)
  assert.equal((await agentReq(legacy.token, 'GET', `/projects/${p1.id}`)).status, 403)

  const linksPath = '/relations?kind=note&id=' + noteAllowed.id + '&limit=1'
  assert.equal((await agentReq(legacy.token,'GET',linksPath)).status,403)
  const reader = (await json(await ownerReq('POST','/auth/agents',{
    name: 'Link reader', scopes: ['notes:read','projects:read','relations:read'],
    noteIds: [noteAllowed.id], projectIds: [p1.id], expiresAt: futureIso,
  }))).body
  const visibleLinks = async (path: string) => json(await agentReq(reader.token,'GET',path))
  for (const [path,expected] of [[linksPath,{ kind: 'project', id: p1.id }],
    ['/relations?kind=project&id=' + p1.id + '&limit=1',fromRef]] as const) {
    const res = await visibleLinks(path)
    assert.equal(res.status,200)
    assert.deepEqual(res.body.items.map((i: any) => i.stableRef),[expected])
    assert.deepEqual(Object.keys(res.body).sort(),['items','nextCursor'])
    assert.equal(res.body.nextCursor,null)
    assert.doesNotMatch(JSON.stringify(res.body),/SECRET|svc-alpha|unavailable/)
  }
  for (const id of [noteHidden.id,999999]) {
    const denied = await visibleLinks('/relations?kind=note&id=' + id)
    assert.equal(denied.status,404)
    assert.equal(denied.body.message,'Resource unavailable')
  }
  assert.equal((await agentReq(reader.token,'POST','/relations',link)).status,403)
  assert.equal((await agentReq(reader.token,'GET','/relations/candidates?kind=note')).status,403)
  assert.equal((await ownerReq('POST','/relations',link,{ authorization: 'Bearer ' + reader.token })).status,403)
  const editReader = (patch: unknown) => ownerReq('PATCH','/auth/agents/' + reader.id,patch)
  await withAgentSession(app, reader.token, async ({ cli, rpc, call }) => {
    const tool = async () => (await rpc('tools/list')).result.tools.find((t: any) => t.name === 'relation_list')
    assert.equal((await tool())?.annotations.readOnlyHint, true)
    const args = { kind: 'project', id: p1.id, direction: 'both', limit: 1 }
    const cmd = ['relations','list','--kind','project','--id',String(p1.id),'--direction','both','--limit','1']
    const page = (await visibleLinks('/relations?kind=project&id=' + p1.id + '&limit=1')).body
    assert.deepEqual(await call('relation_list', args), page)
    assert.deepEqual(JSON.parse((await cli(...cmd)).out), page)
    assert.deepEqual(await call('relation_list', fromRef), (await visibleLinks(linksPath)).body)
    await call('relation_list', { kind: 'note', id: noteHidden.id }, 'http_404')
    assert.equal((await cli(...cmd, '--cursor', '0')).code, 2)
    for (const bad of [{}, { ...args, id: 0 }, { ...args, kind: 'mail' }, { ...args, direction: 'all' }]) {
      assert.equal((await rpc('tools/call', { name: 'relation_list', arguments: bad })).error.code, -32602)
    }
    assert.equal((await editReader({ scopes: ['notes:read','projects:read','relations:read','services:read'] })).status,200)
    const service = { kind: 'service', id: serviceId }
    const next = await call('relation_list', args)
    assert.equal(next.nextCursor, '1')
    const tail = await call('relation_list', { ...args, cursor: next.nextCursor })
    assert.deepEqual([next.items[0].stableRef, tail.items[0].stableRef],[fromRef,service])
    assert.equal(tail.nextCursor,null)
    assert.deepEqual(JSON.parse((await cli(...cmd, '--cursor', next.nextCursor)).out),tail)
    const byService = await call('relation_list', service)
    assert.deepEqual(JSON.parse((await cli('relations','list','--kind','service','--id',serviceId)).out),byService)
    assert.equal((await editReader({ scopes: ['notes:read','projects:read','relations:read'] })).status,200)
    assert.equal((await editReader({ projectIds: [] })).status,200)
    assert.deepEqual((await visibleLinks(linksPath)).body,{ items: [],nextCursor: null })
    await call('relation_list', args, 'http_404')
    assert.equal((await editReader({ noteIds: [] })).status,200)
    assert.equal((await visibleLinks(linksPath)).status,404)
    assert.equal((await editReader({ scopes: ['notes:read'] })).status,200)
    assert.equal((await visibleLinks(linksPath)).status,403)
    assert.equal(await tool(), undefined)
    await call('relation_list', args, 'http_403')
    assert.equal((await cli(...cmd)).code, 3)
  })

  // Restricted Agent: ONLY projects:read + notes:read (noteAllowed ONLY) + tasks:read/write (taskAllowed ONLY)
  // NO assets:read, NO monitors:read, NO services:read, NO host access!
  const restricted = (await json(await ownerReq('POST', '/auth/agents', {
    name: 'Restricted Project Agent',
    scopes: ['projects:read', 'notes:read', 'tasks:read', 'tasks:write'],
    projectIds: [p1.id],
    noteIds: [noteAllowed.id],
    taskIds: [taskAllowed.id],
    expiresAt: futureIso,
  }))).body

  // Capabilities reflect projectIds
  const caps = await json(await agentReq(restricted.token, 'GET', '/capabilities'))
  assert.deepEqual(caps.body.projectIds, [p1.id])

  // Agent sees ONLY p1, NEVER p2 (404)
  const candidatePath = '/projects/' + p1.id + '/candidates?kind=note'
  assert.ok([401, 403].includes((await app.request('/api' + candidatePath, {
    headers: { Authorization: 'Bearer ' + restricted.token },
  })).status))
  assert.ok([401, 403, 404].includes((await agentReq(restricted.token, 'GET', candidatePath)).status))
  const plist = await json(await agentReq(restricted.token, 'GET', '/projects'))
  assert.equal(plist.status, 200)
  assert.equal(plist.body.items.length, 1)
  assert.equal(plist.body.items[0].id, p1.id)
  assert.equal((await agentReq(restricted.token, 'GET', `/projects/${p2.id}`)).status, 404)

  // ZERO-LEAKAGE CHECK on counts, links, search, taskProgress!
  assert.deepEqual(plist.body.items[0].counts, {
    note: 1, task: 1, asset: 0, service: 0, host: 0, monitor: 0,
  })
  const pget = await json(await agentReq(restricted.token, 'GET', `/projects/${p1.id}`))
  assert.equal(pget.status, 200)
  assert.deepEqual(pget.body.counts, { note: 1, task: 1, asset: 0, service: 0, host: 0, monitor: 0 })
  const raw = JSON.stringify(pget.body)
  for (const secret of ['SECRET_HIDDEN_NOTE', 'SECRET_HIDDEN_TASK', 'SECRET_ASSET_ALPHA', 'SECRET_MONITOR_ALPHA', 'SECRET_SERVICE_ALPHA', 'SECRET_HOST_ALPHA', 'TEMP_DANGLING_NOTE']) {
    assert.ok(!raw.includes(secret), `LEAKED ${secret} in agent project response!`)
  }
  // Search inside project cannot probe hidden objects
  const psearch = await json(await agentReq(restricted.token, 'GET', `/projects/${p1.id}?q=SECRET`))
  assert.equal(psearch.status, 200)
  assert.equal(psearch.body.links.length, 0)

  // Archive p2 -> owner default list excludes archived, archived=true shows it
  assert.equal((await ownerReq('POST', `/projects/${p2.id}/archive`, { version: p2.version })).status, 200)
  const activeList = await json(await ownerReq('GET', '/projects'))
  assert.ok(!activeList.body.items.some((x: any) => x.id === p2.id))
  assert.ok((await related('task',taskDep.id)).items.some((x: any) => x.archived && x.stableRef.id === p2.id))
  const archivedList = await json(await ownerReq('GET', '/projects?archived=true'))
  assert.ok(archivedList.body.items.some((x: any) => x.id === p2.id))

  // 3. Ordinary progress notes & version-safe compensating undo
  const freshTask = (await json(await ownerReq('GET', `/tasks/${taskAllowed.id}`))).body
  const noteKey = 'k-note-' + randomUUID()
  const addNote1 = await json(await agentReq(restricted.token, 'POST', `/tasks/${taskAllowed.id}/notes`, {
    version: freshTask.version,
    body: 'SENSITIVE_PROGRESS_TEXT_CHECK_NO_AUDIT_LEAK',
  }, { 'Idempotency-Key': noteKey }))
  assert.equal(addNote1.status, 201, JSON.stringify(addNote1.body))
  const note1Id = addNote1.body.noteId
  const vAfterNote1 = addNote1.body.version

  // Verify agent_audit NEVER stores progress note body or raw idempotency key!
  const auditCheck = await json(await ownerReq('GET', '/collab/audit?taskId=' + taskAllowed.id))
  assert.ok(!JSON.stringify(auditCheck.body).includes('SENSITIVE_PROGRESS_TEXT_CHECK_NO_AUDIT_LEAK'))
  assert.ok(!JSON.stringify(auditCheck.body).includes(noteKey))

  // Undo with stale version -> 409!
  assert.equal((await agentReq(restricted.token, 'POST', `/tasks/${taskAllowed.id}/notes/${note1Id}/undo`, {
    version: freshTask.version,
  }, { 'Idempotency-Key': 'k-undo-stale-' + randomUUID() })).status, 409)

  // Post a second note, then try undoing the FIRST note -> 409!
  const addNote2 = await json(await ownerReq('POST', `/tasks/${taskAllowed.id}/notes`, {
    version: vAfterNote1,
    body: 'Newer note must never be overwritten',
  }))
  assert.equal(addNote2.status, 201)
  assert.equal((await ownerReq('POST', `/tasks/${taskAllowed.id}/notes/${note1Id}/undo`, {
    version: addNote2.body.version,
  })).status, 409)

  // Undo the LATEST note (note2) with exact current version -> succeeds, preserves history!
  const undoOk = await json(await ownerReq('POST', `/tasks/${taskAllowed.id}/notes/${addNote2.body.noteId}/undo`, {
    version: addNote2.body.version,
  }))
  assert.equal(undoOk.status, 200)
  const taskAfterUndo = (await json(await ownerReq('GET', `/tasks/${taskAllowed.id}`))).body
  assert.equal(taskAfterUndo.progressNotes.length, 3)
  assert.ok(taskAfterUndo.progressNotes.some((n: any) => n.id === addNote2.body.noteId && n.revertedById === undoOk.body.noteId))
  assert.ok(taskAfterUndo.progressNotes.some((n: any) => n.id === undoOk.body.noteId && n.revertsNoteId === addNote2.body.noteId))

  // 4. Proposals (advisory only) & Collab overview & revocation
  const propRes = await json(await agentReq(restricted.token, 'POST', '/proposals', {
    taskId: taskAllowed.id,
    projectId: p1.id,
    actionType: 'flag_risk',
    riskLevel: 'high',
    summary: 'High risk config change detected — human approval required',
    evidenceRefs: [{ kind: 'task', id: String(taskAllowed.id) }],
  }))
  assert.equal(propRes.status, 201, JSON.stringify(propRes.body))
  const propId = propRes.body.id

  const ov = await json(await ownerReq('GET', '/collab/overview'))
  assert.equal(ov.status, 200)
  assert.equal(ov.body.openProposalCount, 1)
  assert.ok(Array.isArray(ov.body.agents))
  assert.ok(Array.isArray(ov.body.reviewQueue))
  assert.ok(Array.isArray(ov.body.receipts))
  const restrictedOverview = ov.body.agents.find((a: any) => a.id === restricted.id)
  assert.ok(restrictedOverview)
  assert.equal(restrictedOverview.state, 'active')
  assert.ok(Array.isArray(restrictedOverview.activeLeases))
  for (const tk of restrictedOverview.activeTasks) {
    assert.equal(typeof tk.queueState, 'string')
  }
  const ovRaw = JSON.stringify(ov.body)
  assert.ok(!ovRaw.includes('lease_id_hash'))
  assert.ok(!ovRaw.includes('worker_id_opaque'))

  const ack = await json(await ownerReq('POST', `/collab/proposals/${propId}/acknowledge`, { version: 1 }))
  assert.equal(ack.status, 200)
  assert.equal(ack.body.status, 'acknowledged')
  // Cannot re-decide resolved proposal -> 409
  assert.equal((await ownerReq('POST', `/collab/proposals/${propId}/dismiss`, { version: 2 })).status, 409)

  // Revoke agent -> immediately 401, history retains actor snapshot!
  assert.equal((await ownerReq('POST', `/auth/agents/${restricted.id}/revoke`, {})).status, 200)
  assert.equal((await agentReq(restricted.token, 'GET', '/projects')).status, 401)
  const acts = await json(await ownerReq('GET', `/collab/activities?agentId=${restricted.id}`))
  assert.ok(acts.body.items.length >= 1)
  assert.equal(acts.body.items[0].actorName, 'Restricted Project Agent')

  // 5. P2-7 regression coverage
  // 5a. Invalid query parameters return 400 (including archived when called by Agent)
  assert.equal((await ownerReq('GET', '/projects?archived=maybe')).status, 400)
  assert.equal((await ownerReq('GET', '/projects?limit=51')).status, 400)
  assert.equal((await ownerReq('GET', '/projects?limit=0')).status, 400)
  assert.equal((await ownerReq('GET', '/projects?cursor=abc')).status, 400)
  assert.equal((await ownerReq('GET', '/projects/not-a-number')).status, 400)

  // 5b. projectIds: '*' without resource scopes => zero leakage in list, counts, taskProgress, search
  const wildcardProjAgent = (await json(await ownerReq('POST', '/auth/agents', {
    name: 'Wildcard Project Only',
    scopes: ['projects:read'],
    projectIds: '*',
    expiresAt: futureIso,
  }))).body
  assert.equal((await agentReq(wildcardProjAgent.token, 'GET', '/projects?archived=bogus')).status, 400)
  const wcList = await json(await agentReq(wildcardProjAgent.token, 'GET', '/projects'))
  assert.equal(wcList.status, 200)
  const wcP1 = wcList.body.items.find((x: any) => x.id === p1.id)
  assert.ok(wcP1)
  assert.deepEqual(wcP1.counts, { note: 0, task: 0, asset: 0, service: 0, host: 0, monitor: 0 })
  const wcDetail = await json(await agentReq(wildcardProjAgent.token, 'GET', `/projects/${p1.id}`))
  assert.equal(wcDetail.status, 200)
  assert.equal(wcDetail.body.links.length, 0)
  assert.equal(wcDetail.body.taskProgress, undefined)
  assert.equal((await json(await agentReq(wildcardProjAgent.token, 'GET', `/projects/${p1.id}?q=Alpha`))).body.links.length, 0)

  // 5c. Agent cannot access owner /collab/* endpoints (403)
  assert.equal((await agentReq(wildcardProjAgent.token, 'GET', '/collab/overview')).status, 403)
  assert.equal((await agentReq(wildcardProjAgent.token, 'GET', '/collab/proposals')).status, 403)
  assert.equal((await agentReq(wildcardProjAgent.token, 'POST', `/collab/proposals/${propId}/acknowledge`, { version: 1 })).status, 403)
  assert.equal((await agentReq(wildcardProjAgent.token, 'POST', `/collab/proposals/${propId}/dismiss`, { version: 1 })).status, 403)

  // 5d. P2-2: addLink on unlinked task returns incremented meta.version
  const freshUnlinkedTask = (await json(await ownerReq('POST', '/tasks', { title: 'Version Check Task' }))).body
  const linkTaskRes = await json(await ownerReq('POST', `/projects/${p1.id}/links`, { kind: 'task', id: freshUnlinkedTask.id }))
  assert.equal(linkTaskRes.status, 201)
  assert.equal(linkTaskRes.body.link.meta.version, freshUnlinkedTask.version + 1)

  // 5e. P1-3 & P2-4: note_undo idempotent replay preserves noteId/revertedNoteId; terminal tasks reject note_add/note_undo with 409
  const undoTask = (await json(await ownerReq('POST', '/tasks', { title: 'Undo & Terminal Task' }))).body
  const noteAgent1 = (await json(await ownerReq('POST', '/auth/agents', {
    name: 'Note Agent 1',
    scopes: ['tasks:read', 'tasks:write'],
    taskIds: [undoTask.id],
    expiresAt: futureIso,
  }))).body
  const noteAgent2 = (await json(await ownerReq('POST', '/auth/agents', {
    name: 'Note Agent 2',
    scopes: ['tasks:read', 'tasks:write'],
    taskIds: [undoTask.id],
    expiresAt: futureIso,
  }))).body
  const addedForUndo = await json(await agentReq(noteAgent1.token, 'POST', `/tasks/${undoTask.id}/notes`, {
    version: undoTask.version,
    body: 'First progress note by agent 1',
  }, { 'Idempotency-Key': 'k-na1-' + randomUUID() }))
  assert.equal(addedForUndo.status, 201)
  // Agent 2 cannot undo Agent 1's note (403)
  assert.equal((await agentReq(noteAgent2.token, 'POST', `/tasks/${undoTask.id}/notes/${addedForUndo.body.noteId}/undo`, {
    version: addedForUndo.body.version,
  }, { 'Idempotency-Key': 'k-na2-steal-' + randomUUID() })).status, 403)
  // Agent 1 undo with idempotency key and replay -> exact same noteId & revertedNoteId
  const undoKey = 'k-undo-replay-' + randomUUID()
  const undoFirst = await json(await agentReq(noteAgent1.token, 'POST', `/tasks/${undoTask.id}/notes/${addedForUndo.body.noteId}/undo`, {
    version: addedForUndo.body.version,
  }, { 'Idempotency-Key': undoKey }))
  assert.equal(undoFirst.status, 200)
  const undoReplay = await json(await agentReq(noteAgent1.token, 'POST', `/tasks/${undoTask.id}/notes/${addedForUndo.body.noteId}/undo`, {
    version: addedForUndo.body.version,
  }, { 'Idempotency-Key': undoKey }))
  assert.equal(undoReplay.status, 200)
  assert.equal(undoReplay.body.noteId, undoFirst.body.noteId)
  assert.equal(undoReplay.body.revertedNoteId, undoFirst.body.revertedNoteId)

  // Concurrency race: addLink and note_undo on the same task concurrently
  const raceTask = (await json(await ownerReq('POST', '/tasks', { title: 'Race Task' }))).body
  const raceNote = await json(await ownerReq('POST', `/tasks/${raceTask.id}/notes`, {
    version: raceTask.version,
    body: 'Race note',
  }))
  const [raceLinkRes, raceUndoRes] = await Promise.all([
    ownerReq('POST', `/projects/${p1.id}/links`, { kind: 'task', id: raceTask.id }),
    ownerReq('POST', `/tasks/${raceTask.id}/notes/${raceNote.body.noteId}/undo`, { version: raceNote.body.version }),
  ])
  assert.ok([200, 201, 409].includes(raceLinkRes.status))
  assert.ok([200, 409].includes(raceUndoRes.status))
  assert.ok(!(raceLinkRes.status === 500 || raceUndoRes.status === 500))

  // Terminal task: done & cancelled reject note_add and note_undo with 409
  const doneTask = (await json(await ownerReq('POST', '/tasks', { title: 'Done Task' }))).body
  const doneNote = await json(await ownerReq('POST', `/tasks/${doneTask.id}/notes`, {
    version: doneTask.version,
    body: 'Before done',
  }))
  const approved = await json(await ownerReq('POST', `/tasks/${doneTask.id}/approve`, { version: doneNote.body.version }))
  assert.equal(approved.status, 200)
  assert.equal((await ownerReq('POST', `/tasks/${doneTask.id}/notes`, { version: approved.body.version, body: 'After done' })).status, 409)
  assert.equal((await ownerReq('POST', `/tasks/${doneTask.id}/notes/${doneNote.body.noteId}/undo`, { version: approved.body.version })).status, 409)

  const cancelTask = (await json(await ownerReq('POST', '/tasks', { title: 'Cancel Task' }))).body
  const cancelNote = await json(await ownerReq('POST', `/tasks/${cancelTask.id}/notes`, {
    version: cancelTask.version,
    body: 'Before cancel',
  }))
  const cancelled = await json(await ownerReq('POST', `/tasks/${cancelTask.id}/cancel`, { version: cancelNote.body.version }))
  assert.equal(cancelled.status, 200)
  assert.equal((await ownerReq('POST', `/tasks/${cancelTask.id}/notes`, { version: cancelled.body.version, body: 'After cancel' })).status, 409)
  assert.equal((await ownerReq('POST', `/tasks/${cancelTask.id}/notes/${cancelNote.body.noteId}/undo`, { version: cancelled.body.version })).status, 409)

  // 5f. P2-5: evidenceRefs secret redaction in proposals
  const secretProp = await json(await agentReq(noteAgent1.token, 'POST', '/proposals', {
    taskId: undoTask.id,
    actionType: 'advisory',
    riskLevel: 'low',
    summary: 'Check redacted evidence',
    evidenceRefs: [{ kind: 'receipt', id: 'ref-1', label: 'Bearer sk-1234567890abcdef1234567890' }],
  }))
  assert.equal(secretProp.status, 201)
  assert.ok(!JSON.stringify(secretProp.body.evidenceRefs).includes('sk-1234567890abcdef1234567890'))

  // 候选按页加载，包含通配符的标题仍作字面匹配。
  for (let i = 0; i < 21; i++) {
    assert.equal((await ownerReq('POST', '/notes', { content: 'candidate!%_' + i })).status, 201)
  }
  const first = (await json(await candidates('note', 'candidate!%_'))).body
  assert.equal(first.items.length, 20)
  assert.equal(first.nextCursor, '20')
  const next = (await json(await ownerReq('GET', '/projects/' + p1.id +
    '/candidates?kind=note&q=candidate!%25_&cursor=' + first.nextCursor))).body
  assert.equal(next.items.length, 1)
  assert.equal(next.nextCursor, null)
  assert.equal(new Set([...first.items, ...next.items].map(i => i.resourceId)).size, 21)
  assert.equal((await ownerReq('GET', '/projects/' + p2.id + '/candidates?kind=task')).status, 404)

  // 5g. P2-1: cursor-batched q search finds projects past 200 rows
  for (let i = 0; i < 205; i++) {
    await query(
      `INSERT INTO projects(name,description,archived,version,created_at,updated_at)
       VALUES ('Bulk-${i}','',${opts.pg ? 'FALSE' : '0'},1,'${new Date(now).toISOString()}','${new Date(now).toISOString()}')`,
    )
  }
  const needleSearch = await json(await ownerReq('GET', '/projects?q=Project%20Alpha%20v2'))
  assert.equal(needleSearch.status, 200)
  assert.ok(needleSearch.body.items.some((x: any) => x.id === p1.id))

  // 归档可恢复。服务删除后用相同字符串 ID 重建，旧人工边仍须由所有者手动解除。
  const archivedNote = await ownerReq('PATCH','/notes/' + noteAllowed.id,{ archived: true })
  assert.equal(archivedNote.status,200)
  assert.equal((await related('service',serviceId)).items.find((x: any) => x.edge).archived,true)
  assert.equal((await ownerReq('PATCH','/notes/' + noteAllowed.id,{ archived: false })).status,200)
  assert.equal((await related('service',serviceId)).items.find((x: any) => x.edge).archived,false)
  const temp = { id: 'rel-reuse', name: 'Reuse', kind: 'service', summary: '' }
  assert.ok((await ownerReq('POST','/services/catalog',temp)).ok)
  const initial = await add({ ...link,toRef: { kind: 'service',id: temp.id } })
  assert.equal(initial.status,201)
  assert.ok((await ownerReq('DELETE','/services/catalog/rel-reuse?confirm=rel-reuse',{})).ok)
  assert.ok((await ownerReq('POST','/services/catalog',temp)).ok)
  const staleEdge = (await related('note',noteAllowed.id)).items.find((i: any) => i.edge?.id === initial.body.id)
  assert.equal(staleEdge.status,'unavailable')
  assert.equal(staleEdge.edge.version,2)
  assert.deepEqual((await related('service',temp.id)).items,[])
  assert.equal((await ownerReq('DELETE','/relations/' + initial.body.id,{ version: 1 })).status,409)
  assert.equal((await ownerReq('DELETE','/relations/' + initial.body.id,{ version: 2 })).status,200)

  // 工作台写入必须原子、可重放，项目版本与所属项目均属于请求身份。
  const board = (await json(await ownerReq('POST','/projects',{ name: 'Board' }))).body
  const path = '/projects/' + board.id
  const boardDetail = async () => (await json(await ownerReq('GET',path + '?materials=1'))).body
  assert.equal((await boardDetail()).phase,'')
  assert.equal((await ownerReq('PATCH',path,{ version: 1, phase: 'Pilot' })).status,200)
  assert.equal((await ownerReq('PATCH',path,{ version: 1, phase: 'Stale' })).status,409)
  assert.equal((await boardDetail()).phase,'Pilot')
  const create = async (url: string, input: object, key = randomUUID()) =>
    json(await ownerReq('POST',url,input,{ 'Idempotency-Key': key }))
  const noteInput = { content: 'Board material #pilot', version: 2 }
  const taskInput = { projectId: board.id, projectVersion: 2, title: 'Board action' }
  const outsider = (await json(await ownerReq('POST','/auth/agents',{
    name:'Outsider', scopes:['projects:read','tasks:read','tasks:write'], projectIds:[p1.id], taskIds:[taskAllowed.id], expiresAt:futureIso,
  }))).body
  const noteUrl = path + '/notes'
  assert.equal((await create(noteUrl,{ ...noteInput, version: 1 })).status,409)
  assert.equal((await create('/tasks',{ ...taskInput, projectVersion: 1 })).status,409)
  assert.equal((await create('/tasks',{ ...taskInput, dependsOnTaskId: taskAllowed.id })).status,404)
  assert.equal((await ownerReq('POST',noteUrl,noteInput)).status,400)
  assert.equal((await ownerReq('POST','/tasks',taskInput)).status,400)
  assert.equal((await ownerReq('POST',noteUrl,noteInput,{ authorization: 'Bearer ' + outsider.token })).status,403)
  assert.equal((await agentReq(outsider.token,'GET',path + '?materials=1')).status,404)
  assert.ok(!(await agentReq(outsider.token,'POST','/tasks',taskInput,{ 'Idempotency-Key': randomUUID() })).ok)
  for (const [url,input] of [[noteUrl,noteInput],['/tasks',taskInput]] as const) {
    const key = randomUUID()
    const [a,b] = await Promise.all([create(url,input,key),create(url,input,key)])
    assert.equal(a.status,201, JSON.stringify(a.body))
    assert.deepEqual(a,b)
    assert.equal((await create(url,url === noteUrl ? { ...noteInput, content: 'changed' } :
      { ...taskInput, title: 'changed' },key)).status,409)
  }
  assert.equal((await query("SELECT id FROM tasks WHERE title='Board action'")).length,1)
  assert.equal((await query("SELECT id FROM notes WHERE content='Board material #pilot'")).length,1)
  const firstBoard = await boardDetail()
  assert.equal(firstBoard.counts.note,1)
  assert.equal(firstBoard.counts.task,1)
  assert.equal(firstBoard.links.length,1)
  const boardList = async (q = '') => (await json(await ownerReq('GET','/tasks?projectId=' + board.id + q))).body
  const baseTask = (await boardList()).items[0]
  const blockedTask = await create('/tasks',{ ...taskInput, title: 'Blocked action', dependsOnTaskId: baseTask.id,
    priority: 'high', dueDate: '2020-01-01' })
  assert.equal(blockedTask.status,201)
  const nextTask = (await boardList('&view=next&limit=1')).items[0]
  assert.equal(nextTask.blocker,'Board action')
  assert.equal(nextTask.overdue,true)
  assert.equal((await boardList('&blocked=true&view=overdue&assignee=owner&priority=high')).total,1)
  assert.deepEqual((await boardDetail()).taskProgress,{ todo:2,doing:0,in_review:0,done:0,cancelled:0,blocked:1 })
  const view = await create('/views',{ name:'Board',resourceKind:'task',filter:{projectId:board.id},sort:'newest' })
  const results = async (cursor = '') => json(await ownerReq('GET','/views/' + view.body.id + '/results?limit=1' +
    (cursor ? '&cursor=' + encodeURIComponent(cursor) : '')))
  const page = (await results()).body
  assert.equal(page.total,2)
  assert.match(page.nextCursor,/^sv1:/)
  assert.equal((await results(page.nextCursor)).body.items[0].id,baseTask.id)
  assert.ok((await ownerReq('PATCH','/views/' + view.body.id,{ version:1,filter:{projectId:board.id,blocked:true} })).ok)
  assert.equal((await results(page.nextCursor)).status,409)
  assert.equal((await results()).body.total,1)
  assert.ok((await ownerReq('POST','/tasks/' + baseTask.id + '/approve',{ version:1 })).ok)
  assert.equal((await results()).body.total,0)
  assert.equal((await boardDetail()).taskProgress.blocked,0)
  // 模拟已提交的请求丢失响应，另一端随后解除关联。原键不能重新创建或擅自关联。
  for (const [url,input,kind] of [[noteUrl,noteInput,'note'],['/tasks',taskInput,'task']] as const) {
    const key = randomUUID()
    const original = await create(url,input,key)
    const remove = path + '/links?kind=' + kind + '&resourceId=' + original.body.id
    assert.equal((await ownerReq('DELETE',remove)).status,200)
    const replay = await create(url,input,key)
    assert.equal(replay.status,409)
    assert.equal(replay.body.resourceId,original.body.id)
    assert.equal((await ownerReq('DELETE',remove)).status,404)
  }
  assert.ok((await ownerReq('POST',path + '/archive',{ version:2 })).ok)
  assert.equal((await create(noteUrl,noteInput)).status,404)
  assert.equal((await create('/tasks',taskInput)).status,404)

  return { p1, p2, legacy, restricted, noteAllowed, taskAllowed, propId, tokenSuffix: randomBytes(4).toString('hex') }
}
