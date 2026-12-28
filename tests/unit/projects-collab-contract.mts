import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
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

  // Duplicate link is idempotent (created: false)
  const dup = await json(await ownerReq('POST', `/projects/${p1.id}/links`, { kind: 'note', id: noteAllowed.id }))
  assert.equal(dup.status, 201)
  assert.equal(dup.body.created, false)

  // Tag-based suggestion is read-only & never auto-links
  const noteSuggested = (await json(await ownerReq('POST', '/notes', { content: 'Candidate note #sharedtag' }))).body
  const sugg = await json(await ownerReq('GET', `/projects/${p1.id}/suggestions?tag=sharedtag`))
  assert.equal(sugg.status, 200)
  assert.ok((sugg.body as Array<{ resourceId: string }>).some(s => s.resourceId === String(noteSuggested.id)))

  // Delete dangling note -> owner sees unavailable placeholder
  await ownerReq('DELETE', `/notes/${noteDangling.id}`)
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

  return { p1, p2, legacy, restricted, noteAllowed, taskAllowed, propId, tokenSuffix: randomBytes(4).toString('hex') }
}
