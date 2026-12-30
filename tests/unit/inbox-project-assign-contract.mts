import assert from 'node:assert/strict'
import type { Hono } from 'hono'

const PDF_BYTES = Buffer.from(
  '%PDF-1.4\n1 0 obj << /Type /Page >> endobj\nBT /F1 12 Tf (Gateway Lab Spec) Tj ET\n%%EOF',
  'latin1',
)

export async function runInboxProjectAssignContract(
  app: Hono,
  sql: (query: string) => Promise<readonly Record<string, unknown>[]>,
  pg = false,
) {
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
  assert.ok(cookie.startsWith('pb_session='))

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

  const count = async (table: string) => Number((await sql(`SELECT COUNT(*) AS n FROM ${table}`))[0].n)

  // 1. Seed active projects (including duplicate name) and 1 archived project
  const pGateway = await json(201, '/projects', { method: 'POST', body: JSON.stringify({ name: 'QA Gateway Lab', description: 'Primary gateway' }) })
  const pShop = await json(201, '/projects', { method: 'POST', body: JSON.stringify({ name: 'QA Shop Lab', description: 'Shop docs' }) })
  const pArchived = await json(201, '/projects', { method: 'POST', body: JSON.stringify({ name: 'QA Archived Lab', description: 'Old' }) })
  const pArchivedDone = await json(200, `/projects/${pArchived.id}/archive`, {
    method: 'POST',
    body: JSON.stringify({ version: pArchived.version }),
  })
  assert.equal(pArchivedDone.archived, true)

  // Bump pShop version so we can test stale version conflict
  const pShopV2 = await json(200, `/projects/${pShop.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ version: pShop.version, description: 'Shop docs v2' }),
  })
  assert.equal(pShopV2.version, 2)

  // Issue restricted Agent with inbox:read + inbox:write only
  const agent = await json(201, '/auth/agents', {
    method: 'POST',
    body: JSON.stringify({
      name: 'InboxOnlyAgent',
      scopes: ['inbox:read', 'inbox:write'],
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    }),
  })

  // 2. Agent captures note mentioning QA Gateway Lab; rule enrichment suggests it
  const cap1 = await json(201, '/agent/inbox', {
    method: 'POST',
    headers: { 'idempotency-key': 'ag-cap-1' },
    body: JSON.stringify({
      title: 'Gateway routing research',
      content: 'Research findings for QA Gateway Lab #QA-Gateway',
      tags: ['research'],
    }),
  }, agent.token)

  // Agent cannot see target fields or convert or read projects/notes
  assert.equal((await req(`/agent/inbox/${cap1.id}/convert`, {
    method: 'POST',
    headers: { 'idempotency-key': 'ag-conv-denied' },
    body: JSON.stringify({ version: 1, projects: [{ id: pGateway.id, version: pGateway.version }], scope: 'project_only' }),
  }, agent.token)).status, 403)
  assert.equal((await req('/projects', {}, agent.token)).status, 403)

  // Upload PDF staging attachment as owner
  const pdfRes = await req(`/inbox/${cap1.id}/attachments/upload?name=gateway-spec.pdf`, {
    method: 'POST',
    headers: { 'x-pinfolio-upload': '1', 'content-type': 'application/pdf' },
    body: PDF_BYTES,
  })
  assert.equal(pdfRes.status, 201)
  const pdfMeta = await pdfRes.json() as { attachment: { attachmentId: number }; itemVersion: number }
  const item1Detail = await json(200, `/inbox/${cap1.id}`)

  // Run rule enrichment and verify candidate project is suggested (NOT auto-assigned)
  const enrichJob = await json(201, `/inbox/${cap1.id}/enrichment`, {
    method: 'POST',
    headers: { 'idempotency-key': 'enr-1' },
    body: JSON.stringify({ version: item1Detail.version, mode: 'rules', sync: true }),
  })
  assert.equal(enrichJob.status, 'succeeded')
  assert.ok(enrichJob.result.candidateProjectIds.includes(pGateway.id))

  // Plain tag / enrichment must NOT have created any project_links yet
  assert.equal(await count('project_links'), 0)

  // 3. Validation failures leave inbox item pending with 0 notes/tasks created
  const errNoProj = await json(400, `/inbox/${cap1.id}/convert`, {
    method: 'POST',
    body: JSON.stringify({ version: item1Detail.version, scope: 'project_only' }),
  })
  assert.equal(errNoProj.code, 'no_active_project')

  const errMultiTask = await json(400, `/inbox/${cap1.id}/convert`, {
    method: 'POST',
    body: JSON.stringify({
      version: item1Detail.version,
      targetKind: 'task',
      projects: [{ id: pGateway.id, version: pGateway.version }, { id: pShop.id, version: pShopV2.version }],
    }),
  })
  assert.equal(errMultiTask.code, 'single_project_only')

  assert.equal((await req(`/inbox/${cap1.id}/convert`, {
    method: 'POST',
    body: JSON.stringify({ version: item1Detail.version, targetKind: 'task', scope: 'normal' }),
  })).status, 400)

  assert.equal((await req(`/inbox/${cap1.id}/convert`, {
    method: 'POST',
    body: JSON.stringify({ version: item1Detail.version, targetKind: 'note', title: 'Not allowed for note' }),
  })).status, 400)

  assert.equal((await req(`/inbox/${cap1.id}/convert`, {
    method: 'POST',
    body: JSON.stringify({
      version: item1Detail.version,
      projects: [{ id: pGateway.id, version: pGateway.version }, { id: pGateway.id, version: pGateway.version }],
    }),
  })).status, 400)

  const errMissing = await json(404, `/inbox/${cap1.id}/convert`, {
    method: 'POST',
    body: JSON.stringify({ version: item1Detail.version, projects: [{ id: 999999, version: 1 }] }),
  })
  assert.equal(errMissing.code, 'project_unavailable')

  const errArchived = await json(409, `/inbox/${cap1.id}/convert`, {
    method: 'POST',
    body: JSON.stringify({ version: item1Detail.version, projects: [{ id: pArchived.id, version: pArchivedDone.version }] }),
  })
  assert.equal(errArchived.code, 'project_archived')

  const errConflict = await json(409, `/inbox/${cap1.id}/convert`, {
    method: 'POST',
    body: JSON.stringify({ version: item1Detail.version, projects: [{ id: pShop.id, version: pShop.version }] }),
  })
  assert.equal(errConflict.code, 'project_conflict')

  assert.equal((await json(200, `/inbox/${cap1.id}`)).status, 'pending')
  assert.equal(await count('notes'), 0)
  assert.equal(await count('tasks'), 0)
  assert.equal(await count('project_links'), 0)

  // 4. Atomicity rollback check when agent_audit insert fails during project-linked conversion
  await sql(pg
    ? "ALTER TABLE agent_audit ADD CONSTRAINT fail_pconv CHECK(action <> 'inbox_convert')"
    : "CREATE TRIGGER fail_pconv BEFORE INSERT ON agent_audit WHEN NEW.action='inbox_convert' BEGIN SELECT RAISE(ABORT,'fixture'); END")
  assert.equal((await req(`/inbox/${cap1.id}/convert`, {
    method: 'POST',
    headers: { 'idempotency-key': 'conv-note-shared' },
    body: JSON.stringify({
      version: item1Detail.version,
      projects: [{ id: pGateway.id, version: pGateway.version }, { id: pShop.id, version: pShopV2.version }],
      scope: 'project_only',
    }),
  })).status, 500)
  await sql(pg ? 'ALTER TABLE agent_audit DROP CONSTRAINT fail_pconv' : 'DROP TRIGGER fail_pconv')
  assert.equal((await json(200, `/inbox/${cap1.id}`)).status, 'pending')
  assert.equal(await count('notes'), 0)
  assert.equal(await count('project_links'), 0)
  const attsAfterRollback = await json(200, `/inbox/${cap1.id}/attachments`)
  assert.equal(attsAfterRollback.items[0].state, 'staging')

  // 5. Commit shared project_only note across 2 projects (SINGLE note, 2 links, attachment intact)
  const convPayload = {
    version: item1Detail.version,
    projects: [{ id: pGateway.id, version: pGateway.version }, { id: pShop.id, version: pShopV2.version }],
    scope: 'project_only',
  }
  const convNote = await json(200, `/inbox/${cap1.id}/convert`, {
    method: 'POST',
    headers: { 'idempotency-key': 'conv-note-shared' },
    body: JSON.stringify(convPayload),
  })
  assert.ok(convNote.noteId > 0)
  assert.deepEqual(convNote.projectIds, [pGateway.id, pShop.id])
  assert.equal(convNote.scope, 'project_only')

  // Idempotent replay returns exact same receipt without duplicating note/links
  const replay = await json(200, `/inbox/${cap1.id}/convert`, {
    method: 'POST',
    headers: { 'idempotency-key': 'conv-note-shared' },
    body: JSON.stringify(convPayload),
  })
  assert.deepEqual(replay, convNote)
  assert.equal(await count('notes'), 1)
  assert.equal(await count('project_links'), 2)

  // Different key rejected with 409
  assert.equal((await req(`/inbox/${cap1.id}/convert`, {
    method: 'POST',
    headers: { 'idempotency-key': 'conv-note-dup' },
    body: JSON.stringify(convPayload),
  })).status, 409)

  // Verify note hidden from default notes list, visible in project_only, projects, and search
  const defaultNotes = await json(200, '/notes')
  assert.equal(defaultNotes.length, 0)
  const projOnlyNotes = await json(200, '/notes?scope=project_only')
  assert.equal(projOnlyNotes.length, 1)
  assert.equal(projOnlyNotes[0].id, convNote.noteId)
  assert.equal(projOnlyNotes[0].scope, 'project_only')
  assert.equal(projOnlyNotes[0].projects.length, 2)
  assert.equal(projOnlyNotes[0].attachments.length, 1)
  assert.equal(projOnlyNotes[0].attachments[0].id, pdfMeta.attachment.attachmentId)
  const downloaded = await req(`/attachments/${pdfMeta.attachment.attachmentId}`)
  assert.equal(downloaded.status, 200)
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), PDF_BYTES)

  const searchRes = await json(200, '/search/query', {
    method: 'POST',
    body: JSON.stringify({ q: 'Gateway routing research', scopes: ['notes'] }),
  })
  const noteGroup = searchRes.groups.find((g: any) => g.scope === 'notes')
  assert.ok(noteGroup?.items.some((n: any) => n.id === convNote.noteId))

  // Owner GET /inbox/:id includes targetProjects & targetScope; Agent GET /agent/inbox/:id MUST NOT leak them
  const ownerConverted = await json(200, `/inbox/${cap1.id}`)
  assert.equal(ownerConverted.targetScope, 'project_only')
  assert.deepEqual(ownerConverted.targetProjects.map((p: any) => p.id), [pGateway.id, pShop.id])
  const agentView = await json(200, `/agent/inbox/${cap1.id}`, {}, agent.token)
  assert.equal(agentView.targetId, undefined)
  assert.equal(agentView.targetProjects, undefined)
  assert.equal(agentView.targetScope, undefined)
  assert.equal((await req(`/agent/notes/${convNote.noteId}`, {}, agent.token)).status, 403)

  // Unlinking one project causes replay to return 409 target_unlinked (never creates duplicate)
  await json(200, `/projects/${pShop.id}/links?kind=note&resourceId=${convNote.noteId}`, { method: 'DELETE' })
  const unlinkedReplay = await json(409, `/inbox/${cap1.id}/convert`, {
    method: 'POST',
    headers: { 'idempotency-key': 'conv-note-shared' },
    body: JSON.stringify(convPayload),
  })
  assert.equal(unlinkedReplay.code, 'target_unlinked')
  assert.equal(unlinkedReplay.resourceId, convNote.noteId)
  assert.equal(await count('notes'), 1)

  // 6. Task conversion directly into QA Shop Lab with custom title/description/priority
  const capTask = await json(201, '/agent/inbox', {
    method: 'POST',
    headers: { 'idempotency-key': 'ag-cap-task' },
    body: JSON.stringify({
      title: 'Shop checkout bug',
      content: 'Fix checkout timeout for QA Shop Lab',
      priority: 'normal',
    }),
  }, agent.token)
  const taskConvPayload = {
    version: 1,
    targetKind: 'task',
    title: 'Fix QA Shop checkout timeout',
    content: 'Verified timeout reproduction steps',
    priority: 'high',
    projects: [{ id: pShop.id, version: pShopV2.version }],
  }
  const convTask = await json(200, `/inbox/${capTask.id}/convert`, {
    method: 'POST',
    headers: { 'idempotency-key': 'conv-task-1' },
    body: JSON.stringify(taskConvPayload),
  })
  assert.ok(convTask.taskId > 0)
  assert.deepEqual(convTask.projectIds, [pShop.id])
  assert.equal(convTask.scope, undefined)
  assert.deepEqual(await json(200, `/inbox/${capTask.id}/convert`, {
    method: 'POST',
    headers: { 'idempotency-key': 'conv-task-1' },
    body: JSON.stringify(taskConvPayload),
  }), convTask)

  const shopDetail = await json(200, `/projects/${pShop.id}?materials=1`)
  assert.equal(shopDetail.counts.task, 1)
  assert.equal(shopDetail.taskProgress.todo, 1)
  const taskDetail = await json(200, `/tasks/${convTask.taskId}`)
  assert.equal(taskDetail.title, 'Fix QA Shop checkout timeout')
  assert.equal(taskDetail.priority, 'high')
  assert.equal(taskDetail.sourceKind, 'inbox')
  assert.equal(taskDetail.sourceId, capTask.id)

  const ownerTaskItem = await json(200, `/inbox/${capTask.id}`)
  assert.deepEqual(ownerTaskItem.targetProjects.map((p: any) => p.id), [pShop.id])

  // 7. Legacy convert without projects keeps exact backward-compatible behavior
  const capLegacy = await json(201, '/inbox', {
    method: 'POST',
    body: JSON.stringify({ content: 'Plain inbox item #QA-Gateway' }),
  })
  const legacyConv = await json(200, `/inbox/${capLegacy.id}/convert`, {
    method: 'POST',
    headers: { 'idempotency-key': 'conv-legacy' },
    body: JSON.stringify({ version: 1 }),
  })
  assert.ok(legacyConv.noteId > 0)
  assert.equal(legacyConv.projectIds, undefined)
  assert.equal(legacyConv.scope, undefined)
  const legacyNote = await json(200, `/notes/${legacyConv.noteId}`)
  assert.equal(legacyNote.scope, 'normal')
  assert.equal(legacyNote.projects.length, 0)
}
