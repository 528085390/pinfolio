import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { Hono } from 'hono'
import { hashToken } from '../../server/contexts/identity/domain/tokens.js'

const DAY = 86_400_000

async function json(res: Response) {
  const body = await res.json().catch(() => null) as any
  return { status: res.status, body, headers: res.headers }
}

const SAMPLE_PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n%%EOF\n',
  'utf8',
)

function longMarkdown(title: string, tag: string, pdfUrl: string): string {
  const para = '本项目资料为合成长文验收样本，用于验证收纳后不复制、正文完整保留、附件可下载以及检索可定位。'
  return [
    `# ${title}`,
    '',
    `附件：[spec.pdf](${pdfUrl})`,
    '',
    `标签：#${tag} #docs`,
    '',
    ...Array.from({ length: 28 }, (_, i) => `## 章节 ${i + 1}\n\n${para}（第 ${i + 1} 段）\n`),
  ].join('\n')
}

export async function runNoteScopeContract(
  app: Hono,
  query: (sql: string) => Promise<readonly Record<string, unknown>[]>,
  opts: { pg?: boolean } = {},
) {
  const ownerSession = 'sess-scope-' + randomUUID()
  const now = Date.now()
  const ts = `'${new Date(now).toISOString()}','${new Date(now).toISOString()}','${new Date(now + DAY).toISOString()}'`
  await query(`INSERT INTO sessions(id,token_hash,created_at,last_seen_at,expires_at)
    VALUES ('${ownerSession}','${hashToken(ownerSession)}',${ts})`)
  const cookie = `pb_session=${ownerSession}`

  const req = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    app.request('/api' + path, {
      method,
      headers: {
        cookie,
        origin: 'http://localhost',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })

  // Upload a real synthetic PDF attachment
  const uploadPdf = async (name: string) => {
    const res = await app.request('/api/attachments?name=' + encodeURIComponent(name), {
      method: 'POST',
      headers: {
        cookie,
        origin: 'http://localhost',
        'x-pinfolio-upload': '1',
        'content-length': String(SAMPLE_PDF.length),
      },
      body: SAMPLE_PDF,
    })
    assert.equal(res.status, 201, `PDF upload failed: ${res.status}`)
    return await res.json() as { id: number; url: string; name: string }
  }

  // Create 3 projects: A, B, C
  const projA = (await json(await req('POST', '/projects', { name: 'Alpha Scope', description: 'Project A' }))).body
  const projB = (await json(await req('POST', '/projects', { name: 'Beta Scope', description: 'Project B' }))).body
  const projC = (await json(await req('POST', '/projects', { name: 'Gamma Scope', description: 'Project C' }))).body
  assert.ok(projA.id && projB.id && projC.id)

  // Create 2 long Markdown notes per project (total 6) with PDF attachments
  const docNotes: Array<{ id: number; version: number; pdfId: number; title: string; projectId: number }> = []
  for (const [label, proj] of [['A', projA], ['B', projB], ['C', projC]] as const) {
    for (const idx of [1, 2]) {
      const pdf = await uploadPdf(`spec-${label}-${idx}.pdf`)
      const title = `DOC_${label}_${idx}_SPEC`
      const created = await json(await req('POST', '/notes', {
        content: longMarkdown(title, `proj${label}`, pdf.url),
      }))
      assert.equal(created.status, 201)
      assert.equal(created.body.scope, 'normal')
      assert.deepEqual(created.body.projects, [])
      const link = await json(await req('POST', `/projects/${proj.id}/links`, { kind: 'note', id: created.body.id }))
      assert.equal(link.status, 201)
      docNotes.push({ id: created.body.id, version: created.body.version, pdfId: pdf.id, title, projectId: proj.id })
    }
  }

  // Also link docNotes[0] (X) to BOTH Project A and Project B
  const noteX = docNotes[0]!
  const linkXB = await json(await req('POST', `/projects/${projB.id}/links`, { kind: 'note', id: noteX.id }))
  assert.equal(linkXB.status, 201)
  const noteXFresh = (await json(await req('GET', `/notes/${noteX.id}`))).body
  assert.deepEqual(noteXFresh.projects.map((p: any) => p.id), [projA.id, projB.id])

  // Normal entry note + unlinked note
  const entryNote = (await json(await req('POST', '/notes', { content: 'ENTRY_PORTAL_NOTE short index' }))).body
  const unlinkedNote = (await json(await req('POST', '/notes', { content: 'UNLINKED_SCRATCH_NOTE' }))).body

  // Validation: cannot create note directly as project_only
  const badCreate = await json(await req('POST', '/notes', { content: 'nope', scope: 'project_only' }))
  assert.equal(badCreate.status, 400)
  assert.equal(badCreate.body.code, 'no_active_project')

  // Validation: invalid scope query returns 400
  assert.equal((await json(await req('GET', '/notes?scope=bogus'))).status, 400)

  // Validation: cannot hide unlinked note
  const badHide = await json(await req('PATCH', `/notes/${unlinkedNote.id}`, {
    scope: 'project_only',
    version: unlinkedNote.version,
  }))
  assert.equal(badHide.status, 400)
  assert.equal(badHide.body.code, 'no_active_project')

  // Hide note X via single PATCH with version optimistic lock
  const staleHide = await json(await req('PATCH', `/notes/${noteX.id}`, {
    scope: 'project_only',
    version: noteX.version + 99,
  }))
  assert.equal(staleHide.status, 409)

  const hidX = await json(await req('PATCH', `/notes/${noteX.id}`, {
    scope: 'project_only',
    version: noteX.version,
  }))
  assert.equal(hidX.status, 200)
  assert.equal(hidX.body.id, noteX.id)
  assert.equal(hidX.body.scope, 'project_only')
  assert.equal(hidX.body.version, noteX.version + 1)
  assert.deepEqual(hidX.body.projects.map((p: any) => p.id), [projA.id, projB.id])

  // Verify default Notes hides X, scope=project_only shows X, scope=all shows both
  const defaultList = await json(await req('GET', '/notes'))
  assert.equal(defaultList.status, 200)
  assert.ok(!defaultList.body.some((n: any) => n.id === noteX.id))
  assert.ok(defaultList.body.some((n: any) => n.id === entryNote.id))

  const projOnlyList = await json(await req('GET', '/notes?scope=project_only'))
  assert.equal(projOnlyList.status, 200)
  assert.equal(projOnlyList.body.length, 1)
  assert.equal(projOnlyList.body[0].id, noteX.id)

  const allList = await json(await req('GET', '/notes?scope=all'))
  assert.equal(allList.status, 200)
  assert.ok(allList.body.some((n: any) => n.id === noteX.id))
  assert.ok(allList.body.some((n: any) => n.id === entryNote.id))

  // Verify X is visible and NOT duplicated in both A and B, PDF downloadable byte-for-byte
  const detailA = (await json(await req('GET', `/projects/${projA.id}`))).body
  const detailB = (await json(await req('GET', `/projects/${projB.id}`))).body
  const linkXInA = detailA.grouped.note.find((l: any) => Number(l.resourceId) === noteX.id)
  const linkXInB = detailB.grouped.note.find((l: any) => Number(l.resourceId) === noteX.id)
  assert.ok(linkXInA && linkXInA.status === 'available' && linkXInA.meta.scope === 'project_only')
  assert.ok(linkXInB && linkXInB.status === 'available' && linkXInB.meta.scope === 'project_only')
  assert.equal(linkXInA.meta.activeProjectCount, 2)
  assert.equal(linkXInB.meta.activeProjectCount, 2)
  const pdfRes = await app.request(`/api/attachments/${noteX.pdfId}`, { headers: { cookie } })
  assert.equal(pdfRes.status, 200)
  assert.deepEqual(Buffer.from(await pdfRes.arrayBuffer()), SAMPLE_PDF)

  // Edit X while project_only keeps scope and attachments
  const editedX = await json(await req('PATCH', `/notes/${noteX.id}`, {
    content: hidX.body.content + '\n\nEdited inside project docs.',
    version: hidX.body.version,
  }))
  assert.equal(editedX.status, 200)
  assert.equal(editedX.body.scope, 'project_only')
  assert.equal(editedX.body.attachments.length, 1)
  assert.equal(editedX.body.attachments[0].id, noteX.pdfId)

  // Archived note & deleted note distinction in Projects + delivery evidence protection
  const archivedDoc = (await json(await req('POST', '/notes', { content: 'ARCHIVED_DOC_TITLE body' }))).body
  await req('POST', `/projects/${projA.id}/links`, { kind: 'note', id: archivedDoc.id })
  const taskDeliv = (await json(await req('POST', '/tasks', { title: 'Delivery Check Task' }))).body
  await req('POST', `/tasks/${taskDeliv.id}/submit`, {
    version: taskDeliv.version,
    summary: 'Delivered via note',
    resultNoteId: archivedDoc.id,
  })
  // 待验收成果便签归档必须先说明影响并显式确认，未确认时服务端拒绝且不改变状态
  const archBlocked = await json(await req('PATCH', `/notes/${archivedDoc.id}`, {
    archived: true,
    version: archivedDoc.version,
  }))
  assert.equal(archBlocked.status, 409)
  assert.equal(archBlocked.body.code, 'result_note_in_review')
  assert.equal(archBlocked.body.error, '该便签是待验收任务 #' + taskDeliv.id + ' 的成果便签，归档前请先验收或退回；如仍要归档，请明确确认（归档不会删除便签，也不会解除任务关联）。')
  assert.equal((await json(await req('GET', `/notes/${archivedDoc.id}`))).body.archived, false)
  const archRes = await json(await req('PATCH', `/notes/${archivedDoc.id}`, {
    archived: true,
    archiveConfirmed: true,
    version: archivedDoc.version,
  }))
  assert.equal(archRes.status, 200)
  // Cannot hide archived note into project_only
  const hideArch = await json(await req('PATCH', `/notes/${archivedDoc.id}`, {
    scope: 'project_only',
    version: archRes.body.version,
  }))
  assert.equal(hideArch.status, 400)
  assert.equal(hideArch.body.code, 'note_archived')

  const deletedDoc = (await json(await req('POST', '/notes', { content: 'DELETED_DOC_TITLE body' }))).body
  await req('POST', `/projects/${projA.id}/links`, { kind: 'note', id: deletedDoc.id })
  await req('DELETE', `/notes/${deletedDoc.id}`)

  const detailAAfter = (await json(await req('GET', `/projects/${projA.id}`))).body
  const archLink = detailAAfter.grouped.note.find((l: any) => Number(l.resourceId) === archivedDoc.id)
  const delLink = detailAAfter.grouped.note.find((l: any) => Number(l.resourceId) === deletedDoc.id)
  assert.equal(archLink.status, 'unavailable')
  assert.equal(archLink.meta.reason, 'archived')
  // 未命名便签在项目链接里显示安全标题「无标题」，不再暴露正文首行
  assert.equal(archLink.title, '无标题')
  assert.ok(!String(archLink.title).includes('ARCHIVED_DOC_TITLE'))
  assert.equal(delLink.status, 'unavailable')
  assert.equal(delLink.meta.reason, 'deleted')
  assert.equal(delLink.title, null)

  // 已归档成果便签仍保留原任务关联：所有者可直接只读查看并看到归档状态，不能以归档冒充删除
  const taskCheck = (await json(await req('GET', `/tasks/${taskDeliv.id}`))).body
  assert.equal(taskCheck.resultNoteId, archivedDoc.id)
  assert.deepEqual(taskCheck.resultNote, { status: 'archived', id: archivedDoc.id, archived: true })
  // 归档可恢复；恢复后任务历史回到可用状态，原关联保持不变
  const restoredTaskNote = await json(await req('PATCH', `/notes/${archivedDoc.id}`, {
    archived: false,
    archiveConfirmed: true,
    version: archRes.body.version,
  }))
  assert.equal(restoredTaskNote.status, 200)
  assert.equal(restoredTaskNote.body.archived, false)
  assert.deepEqual((await json(await req('GET', `/tasks/${taskDeliv.id}`))).body.resultNote, { status: 'available', id: archivedDoc.id })
  // 再次归档回来以保持后续用例仍验证归档态
  const reArch = await json(await req('PATCH', `/notes/${archivedDoc.id}`, {
    archived: true,
    archiveConfirmed: true,
    version: restoredTaskNote.body.version,
  }))
  assert.equal(reArch.status, 200)

  // Batch scope endpoint: mixed success / no_active_project / conflict / note_archived / not_found
  const docC1 = docNotes[4]!
  const batchRes = await json(await req('POST', '/notes/scope-batch', {
    scope: 'project_only',
    items: [
      { id: docNotes[1]!.id, version: docNotes[1]!.version },
      { id: docNotes[2]!.id, version: docNotes[2]!.version },
      { id: docNotes[3]!.id, version: docNotes[3]!.version },
      { id: docC1.id, version: docC1.version + 10 }, // stale conflict
      { id: unlinkedNote.id, version: unlinkedNote.version }, // no active project
      { id: archivedDoc.id, version: reArch.body.version }, // archived
      { id: 999999, version: 1 }, // not found
    ],
  }))
  assert.equal(batchRes.status, 200)
  assert.deepEqual(batchRes.body.summary, { total: 7, succeeded: 3, failed: 4 })
  const byId = new Map<number, any>(batchRes.body.results.map((r: any) => [r.id, r]))
  assert.equal(byId.get(docNotes[1]!.id).ok, true)
  assert.equal(byId.get(docC1.id).code, 'conflict')
  assert.equal(byId.get(docC1.id).currentVersion, docC1.version)
  assert.equal(byId.get(unlinkedNote.id).code, 'no_active_project')
  assert.equal(byId.get(archivedDoc.id).code, 'note_archived')
  assert.equal(byId.get(999999).code, 'not_found')

  // Non-object JSON payloads, duplicate IDs, and empty items rejected with 400
  for (const rawBody of ['null', '[]', '"bad"', '123']) {
    const badRes = await json(await app.request('/api/notes/scope-batch', {
      method: 'POST',
      headers: { cookie, origin: 'http://localhost', 'Content-Type': 'application/json' },
      body: rawBody,
    }))
    assert.equal(badRes.status, 400, `Expected 400 for body=${rawBody}, got ${badRes.status}`)
    assert.equal(badRes.body.code, 'invalid_items')
  }
  assert.equal((await json(await req('POST', '/notes/scope-batch', { scope: 'normal', items: [] }))).status, 400)
  assert.equal((await json(await req('POST', '/notes/scope-batch', {
    scope: 'normal',
    items: [{ id: noteX.id }, { id: noteX.id }],
  }))).status, 400)

  // Search (POST /search/query and legacy GET /search) finds project_only notes with project refs
  const searchRes = await json(await req('POST', '/search/query', { q: 'DOC_A_1_SPEC', scopes: ['notes'] }))
  assert.equal(searchRes.status, 200)
  const hit = searchRes.body.groups[0].items.find((it: any) => it.id === noteX.id)
  assert.ok(hit, 'project_only note must remain searchable in unified search')
  assert.equal(hit.noteScope, 'project_only')
  assert.deepEqual(hit.projects.map((p: any) => p.id), [projA.id, projB.id])

  const legacySearch = await json(await req('GET', '/search?q=DOC_A_1_SPEC'))
  assert.equal(legacySearch.status, 200)
  assert.ok(legacySearch.body.notes.some((n: any) => n.id === noteX.id))

  // Saved views backward compatibility: omitted scope matches both normal and project_only
  const legacyView = (await json(await req('POST', '/views', {
    name: 'All docs view',
    resourceKind: 'note',
    filter: { archived: '0', q: 'DOC_' },
  }))).body
  const legacyViewRes = (await json(await req('GET', `/views/${legacyView.id}/results`))).body
  assert.equal(legacyViewRes.total, 6)

  const onlyProjView = (await json(await req('POST', '/views', {
    name: 'Only project docs',
    resourceKind: 'note',
    filter: { archived: '0', scope: 'project_only' },
  }))).body
  const onlyProjViewRes = (await json(await req('GET', `/views/${onlyProjView.id}/results`))).body
  assert.equal(onlyProjViewRes.total, 4)

  const onlyNormalView = (await json(await req('POST', '/views', {
    name: 'Only normal notes',
    resourceKind: 'note',
    filter: { archived: '0', scope: 'normal', q: 'DOC_' },
  }))).body
  const onlyNormalViewRes = (await json(await req('GET', `/views/${onlyNormalView.id}/results`))).body
  assert.equal(onlyNormalViewRes.total, 2)

  // Invalid scope in saved view rejected
  assert.equal((await json(await req('POST', '/views', {
    name: 'Bad',
    resourceKind: 'note',
    filter: { scope: 'secret' },
  }))).status, 400)

  // Unlink X from A: still in B, no orphan warning
  const unlinkXA = await json(await req('DELETE', `/projects/${projA.id}/links/${linkXInA.id}`))
  assert.equal(unlinkXA.status, 200)
  assert.equal(unlinkXA.body.noteScopeWarning, undefined)

  // Unlink X from B (last active project!): returns noteScopeWarning & bumps orphan stat
  const unlinkXB = await json(await req('DELETE', `/projects/${projB.id}/links/${linkXInB.id}`))
  assert.equal(unlinkXB.status, 200)
  assert.deepEqual(unlinkXB.body.noteScopeWarning, { noteId: noteX.id, scope: 'project_only', activeProjectCount: 0 })

  const statsAfterUnlink = (await json(await req('GET', '/stats'))).body
  assert.equal(statsAfterUnlink.notesProjectOnly, 4)
  assert.ok(statsAfterUnlink.notesProjectOnlyOrphan >= 1)

  // Archive Project A: docNotes[1] (only in A) becomes orphanedProjectOnlyNotes
  const archProjA = await json(await req('POST', `/projects/${projA.id}/archive`, { version: projA.version }))
  assert.equal(archProjA.status, 200)
  assert.ok(archProjA.body.orphanedProjectOnlyNotes?.some((n: any) => n.id === docNotes[1]!.id))

  // Restore X to normal (allowed even with 0 active projects) -> same ID/content/attachments
  const xCur = (await json(await req('GET', `/notes/${noteX.id}`))).body
  const restoredX = await json(await req('PATCH', `/notes/${noteX.id}`, { scope: 'normal', version: xCur.version }))
  assert.equal(restoredX.status, 200)
  assert.equal(restoredX.body.id, noteX.id)
  assert.equal(restoredX.body.scope, 'normal')
  assert.equal(restoredX.body.attachments[0].id, noteX.pdfId)
  assert.ok((await json(await req('GET', '/notes'))).body.some((n: any) => n.id === noteX.id))

  // Export includes normal, project_only, and archived
  const exported = (await json(await req('GET', '/export'))).body
  assert.ok(exported.notes.some((n: any) => n.id === noteX.id))
  assert.ok(exported.notes.some((n: any) => n.id === docNotes[1]!.id))
  assert.ok(exported.notes.some((n: any) => n.id === archivedDoc.id))

  // Agent ACL unchanged: project membership + project_only grants ZERO access
  const agentIssued = (await json(await req('POST', '/auth/agents', {
    name: 'scope-restricted',
    description: 'cannot see project_only or batch',
    noteIds: [],
    projectIds: [projB.id],
    scopes: ['notes:read', 'notes:write', 'projects:read'],
    expiresAt: '2035-01-01T00:00:00Z',
  }))).body
  const agentToken = agentIssued.token as string
  const agentReq = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    app.request('/api' + path, {
      method,
      headers: {
        Authorization: 'Bearer ' + agentToken,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })

  // Cannot read ungranted project_only note
  assert.equal((await agentReq('GET', `/agent/notes/${docNotes[2]!.id}`)).status, 404)
  // Cannot see ungranted project_only note in project B
  const agentProjB = (await json(await agentReq('GET', `/agent/projects/${projB.id}`))).body
  assert.equal(agentProjB.counts.note, 0)
  // Cannot call owner batch endpoint
  assert.equal((await agentReq('POST', '/notes/scope-batch', { scope: 'normal', items: [{ id: docNotes[2]!.id }] })).status, 403)

  // Grant explicit read+write on one project_only note, verify Agent cannot modify scope
  const agentWriter = (await json(await req('POST', '/auth/agents', {
    name: 'scope-writer',
    description: 'explicit note only',
    noteIds: [docNotes[2]!.id],
    scopes: ['notes:read', 'notes:write'],
    expiresAt: '2035-01-01T00:00:00Z',
  }))).body
  const docB1 = (await json(await req('GET', `/notes/${docNotes[2]!.id}`))).body
  const agentPatchScope = await app.request(`/api/agent/notes/${docB1.id}`, {
    method: 'PATCH',
    headers: {
      Authorization: 'Bearer ' + agentWriter.token,
      'Content-Type': 'application/json',
      'Idempotency-Key': 'scope-attempt-' + randomUUID(),
    },
    body: JSON.stringify({ content: 'agent edit', version: docB1.version, scope: 'normal' }),
  })
  assert.equal(agentPatchScope.status, 400)
  assert.equal((await json(await req('GET', `/notes/${docB1.id}`))).body.scope, 'project_only')

  // 500+ notes synthetic pagination regression
  const createdTs = new Date().toISOString()
  for (let i = 0; i < 505; i++) {
    await query(
      `INSERT INTO notes(content,pinned,archived,done,scope,created_at,updated_at)
       VALUES ('SYNTH_BULK_${i}',${opts.pg ? 'FALSE,FALSE,FALSE' : '0,0,0'},'normal','${createdTs}','${createdTs}')`,
    )
  }
  const page1 = await json(await req('GET', '/notes?limit=500&offset=0'))
  assert.equal(page1.status, 200)
  assert.equal(page1.body.length, 500)
  assert.ok(Number(page1.headers.get('X-Total-Count')) >= 507)
  assert.equal(page1.headers.get('X-Has-More'), 'true')
  assert.ok(page1.body.every((n: any) => n.scope === 'normal'))
  const projOnlyAfterBulk = await json(await req('GET', '/notes?scope=project_only&limit=50'))
  assert.equal(projOnlyAfterBulk.body.length, 3)
}
