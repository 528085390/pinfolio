// #635 合同测试：SQLite 与 PG17 共用同一组断言（P1 归档成果/危险写入、P2-2 标签范围计数、P2-3 安全标题、P3 流程完成判定）。
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { Hono } from 'hono'
import { hashToken } from '../../server/contexts/identity/domain/tokens.js'

async function json(res: Response) {
  const body = await res.json().catch(() => null) as any
  return { status: res.status, body }
}

export async function runIssue635Contract(app: Hono, sql: (query: string) => Promise<readonly Record<string, unknown>[]>) {
  const ownerSession = 'sess-635-' + randomUUID()
  const now = new Date().toISOString()
  const expires = new Date(Date.now() + 86_400_000).toISOString()
  await sql(`INSERT INTO sessions(id,token_hash,created_at,last_seen_at,expires_at) VALUES ('${ownerSession}','${hashToken(ownerSession)}','${now}','${now}','${expires}')`)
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
  const ok = async (method: string, path: string, body?: unknown, status = 200, headers: Record<string, string> = {}) => {
    const res = await req(method, path, body, headers)
    const text = await res.text()
    assert.equal(res.status, status, `${method} ${path} -> ${res.status} ${text}`)
    return text ? JSON.parse(text) : null
  }

  // ---------- P2-2 / P2-3：范围标签计数与安全标题 ----------
  const project = await ok('POST', '/projects', { name: 'I635 Project' }, 201)
  const dotNotes: Array<{ id: number; version: number }> = []
  // 4 normal #dot
  for (let i = 0; i < 4; i++) dotNotes.push(await ok('POST', '/notes', { content: `normal dot note ${i} #dot` }, 201))
  // 8 project_only #dot
  for (let i = 0; i < 8; i++) {
    const n = await ok('POST', '/notes', { content: `project doc dot note ${i} #dot` }, 201)
    await ok('POST', `/projects/${project.id}/links`, { kind: 'note', id: n.id }, 201)
    await ok('PATCH', `/notes/${n.id}`, { scope: 'project_only', version: n.version })
  }
  // 4 archived #dot
  for (let i = 0; i < 4; i++) {
    const n = await ok('POST', '/notes', { content: `archived dot note ${i} #dot` }, 201)
    await ok('PATCH', `/notes/${n.id}`, { archived: true, version: n.version })
  }
  const boot = await ok('GET', '/bootstrap')
  const dotTag = boot.tags.find((t: any) => t.name === 'dot')
  assert.ok(dotTag, 'tag #dot exists')
  assert.equal(dotTag.notes, 16, 'global tag count unchanged (includes all scopes and archived)')
  const scopeCount = async (scope: string, archived?: string) =>
    ok('GET', `/tags/note-counts?scope=${scope}${archived ? '&archived=' + archived : ''}`)
  assert.equal((await scopeCount('normal')).counts[String(dotTag.id)], 4)
  assert.equal((await scopeCount('project_only')).counts[String(dotTag.id)], 8)
  assert.equal((await scopeCount('all')).counts[String(dotTag.id)], 12)
  assert.equal((await scopeCount('all', '1')).counts[String(dotTag.id)], 4)
  assert.equal((await req('GET', '/tags/note-counts?scope=bogus')).status, 400)
  // 查询计数不删除、不改写标签
  const tagsAfter = await ok('GET', '/tags')
  assert.ok(tagsAfter.some((t: any) => t.id === dotTag.id && t.name === 'dot'))

  // 运秘密合成链接的未命名便签：选择器 / 搜索 / 项目链接都不得泄露原文
  const secret = 'SYNTHETIC-TOKEN-' + randomUUID().replace(/-/g, '')
  const secretUrl = 'https://example.invalid/reset?token=' + secret
  const secretNote = await ok('POST', '/notes', { content: secretUrl }, 201)
  const titledNote = await ok('POST', '/notes', { content: '# 公开标题 Note\n\n正文' }, 201)
  const candidates = await ok('GET', `/projects/${project.id}/candidates?kind=note&q=${encodeURIComponent(secret.slice(0, 20))}`)
  assert.equal(candidates.items.length, 1)
  assert.equal(candidates.items[0].title, '无标题')
  assert.doesNotMatch(JSON.stringify(candidates), new RegExp(secret.slice(0, 14)))
  assert.doesNotMatch(JSON.stringify(candidates), /https?:/)
  const titledCandidate = await ok('GET', `/projects/${project.id}/candidates?kind=note&q=${encodeURIComponent('公开标题')}`)
  assert.equal(titledCandidate.items[0].title, '公开标题 Note')
  const taskCandidates = await ok('GET', `/tasks/candidates?kind=note&q=${encodeURIComponent(secret.slice(0, 20))}`)
  assert.equal(taskCandidates.items.length, 1)
  assert.equal(taskCandidates.items[0].title, '无标题')
  assert.doesNotMatch(JSON.stringify(taskCandidates), new RegExp(secret.slice(0, 14)))
  const relCandidates = await ok('GET', `/relations/candidates?kind=note&q=${encodeURIComponent(secret.slice(0, 20))}`)
  assert.equal(relCandidates.items.length, 1)
  assert.equal(relCandidates.items[0].title, '无标题')
  assert.doesNotMatch(JSON.stringify(relCandidates), new RegExp(secret.slice(0, 14)))
  const search = await ok('POST', '/search/query', { q: secret.slice(0, 20), scopes: ['notes'] })
  const hit = search.groups[0].items.find((it: any) => it.id === secretNote.id)
  assert.ok(hit, 'secret note still searchable by its content')
  assert.match(hit.label, /无标题/)
  assert.doesNotMatch(hit.label, new RegExp(secret.slice(0, 14)))
  assert.doesNotMatch(hit.label, /https?:/)
  await ok('POST', `/projects/${project.id}/links`, { kind: 'note', id: secretNote.id }, 201)
  await ok('POST', `/projects/${project.id}/links`, { kind: 'note', id: titledNote.id }, 201)
  // 保存视图结果：未命名秘密便签同样只返回安全标题与脱敏摘要
  const view = await ok('POST', '/views', { name: 'I635 safe view', resourceKind: 'note', filter: { q: secret.slice(0, 16), archived: '0' }, sort: 'newest' }, 201)
  const viewRes = await ok('GET', `/views/${view.id}/results`)
  const viewItem = viewRes.items.find((it: any) => Number(it.id) === secretNote.id)
  assert.ok(viewItem, 'saved view finds the secret note by content')
  assert.equal(viewItem.title, '无标题')
  assert.match(viewItem.summary, /链接已脱敏/)
  assert.doesNotMatch(JSON.stringify([viewItem.title, viewItem.summary]), new RegExp(secret))
  const detail = await ok('GET', `/projects/${project.id}`)
  const secretLink = detail.grouped.note.find((l: any) => Number(l.resourceId) === secretNote.id)
  assert.equal(secretLink.title, '无标题')
  const titledLink = detail.grouped.note.find((l: any) => Number(l.resourceId) === titledNote.id)
  assert.equal(titledLink.title, '公开标题 Note')

  // ---------- P1-1：待验收归档确认、归档成果只读关联、删除与权限边界 ----------
  const resultNote = await ok('POST', '/notes', { content: '# 成果便签\n\n合成交付内容' }, 201)
  const task = await ok('POST', '/tasks', { title: 'I635 review task' }, 201)
  await ok('POST', `/tasks/${task.id}/submit`, { version: task.version, summary: 'delivered', resultNoteId: resultNote.id })
  const blocked = await json(await req('PATCH', `/notes/${resultNote.id}`, { archived: true, version: resultNote.version }))
  assert.equal(blocked.status, 409)
  assert.equal(blocked.body.code, 'result_note_in_review')
  assert.equal((await ok('GET', `/notes/${resultNote.id}`)).archived, false)
  const archived = await ok('PATCH', `/notes/${resultNote.id}`, { archived: true, archiveConfirmed: true, version: resultNote.version })
  const taskDetail = await ok('GET', `/tasks/${task.id}`)
  assert.equal(taskDetail.status, 'in_review')
  assert.equal(taskDetail.resultNoteId, resultNote.id)
  assert.deepEqual(taskDetail.resultNote, { status: 'archived', id: resultNote.id, archived: true })
  // 归档后可只读读取正文（所有者）
  assert.equal((await ok('GET', `/notes/${resultNote.id}`)).content, resultNote.content)
  // 恢复后任务历史回到 available，原关联不变
  const restored = await ok('PATCH', `/notes/${resultNote.id}`, { archived: false, archiveConfirmed: true, version: archived.version })
  assert.deepEqual((await ok('GET', `/tasks/${task.id}`)).resultNote, { status: 'available', id: resultNote.id })
  // 再次归档以验证 Agent 边界
  await ok('PATCH', `/notes/${resultNote.id}`, { archived: true, archiveConfirmed: true, version: restored.version })
  // 真删除：任务历史不可用且不再返回 resultNoteId
  const goneNote = await ok('POST', '/notes', { content: '# 将被删除的成果\n\n正文' }, 201)
  const task2 = await ok('POST', '/tasks', { title: 'I635 deleted result task' }, 201)
  await ok('POST', `/tasks/${task2.id}/submit`, { version: task2.version, summary: 'deleted later', resultNoteId: goneNote.id })
  await ok('DELETE', `/notes/${goneNote.id}`)
  const task2Detail = await ok('GET', `/tasks/${task2.id}`)
  assert.deepEqual(task2Detail.resultNote, { status: 'unavailable' })
  assert.ok(!('resultNoteId' in task2Detail))
  // 受限 Agent：只有 tasks:read 或没有该便签授权时，归档成果不可见，也不扩权
  const grant = await ok('POST', '/auth/agents', {
    name: 'i635-agent',
    scopes: ['tasks:read'],
    taskIds: [task.id],
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  }, 201)
  const agentView = await json(await app.request('/api/agent/tasks/' + task.id, { headers: { authorization: 'Bearer ' + grant.token } }))
  assert.equal(agentView.status, 200)
  assert.deepEqual(agentView.body.resultNote, { status: 'unavailable' })
  assert.ok(!('resultNoteId' in agentView.body))
  assert.doesNotMatch(JSON.stringify(agentView.body), /合成交付内容/)
  await ok('POST', `/auth/agents/${grant.id}/revoke`, {})

  // ---------- P1-2：危险写入服务端校验（版本 + 显式确认 + 归档状态） ----------
  const active = await ok('POST', '/notes', { content: 'active note for delete guard' }, 201)
  const delActive = await json(await req('DELETE', `/notes/${active.id}?version=${active.version}&confirm=permanent`))
  assert.equal(delActive.status, 409)
  assert.equal(delActive.body.code, 'note_not_archived')
  assert.equal((await ok('GET', `/notes/${active.id}`)).id, active.id)
  const archForDel = await ok('POST', '/notes', { content: 'archived note for delete guard' }, 201)
  const archForDel2 = await ok('PATCH', `/notes/${archForDel.id}`, { archived: true, version: archForDel.version })
  const noConfirm = await json(await req('DELETE', `/notes/${archForDel.id}?version=${archForDel2.version}`))
  assert.equal(noConfirm.status, 400)
  assert.equal(noConfirm.body.code, 'confirm_required')
  // confirm-only / 空 version / 非法 version 都必须走严格校验，绝不落入无保护兼容分支
  const confirmOnly = await json(await req('DELETE', `/notes/${active.id}?confirm=permanent`))
  assert.equal(confirmOnly.status, 400)
  assert.equal(confirmOnly.body.code, 'invalid_version')
  const emptyConfirm = await json(await req('DELETE', `/notes/${active.id}?confirm=`))
  assert.equal(emptyConfirm.status, 400)
  assert.equal(emptyConfirm.body.code, 'invalid_version')
  const emptyVersion = await json(await req('DELETE', `/notes/${active.id}?version=`))
  assert.equal(emptyVersion.status, 400)
  assert.equal(emptyVersion.body.code, 'invalid_version')
  const emptyVersionWithConfirm = await json(await req('DELETE', `/notes/${active.id}?version=&confirm=permanent`))
  assert.equal(emptyVersionWithConfirm.status, 400)
  assert.equal(emptyVersionWithConfirm.body.code, 'invalid_version')
  const badVersion = await json(await req('DELETE', `/notes/${archForDel.id}?version=abc&confirm=permanent`))
  assert.equal(badVersion.status, 400)
  assert.equal(badVersion.body.code, 'invalid_version')
  assert.equal((await ok('GET', `/notes/${active.id}`)).id, active.id)
  const staleDel = await json(await req('DELETE', `/notes/${archForDel.id}?version=${archForDel2.version + 5}&confirm=permanent`))
  assert.equal(staleDel.status, 409)
  assert.equal(staleDel.body.code, 'conflict')
  assert.equal((await ok('GET', `/notes/${archForDel.id}`)).id, archForDel.id)
  await ok('DELETE', `/notes/${archForDel.id}?version=${archForDel2.version}&confirm=permanent`)
  assert.equal((await req('GET', `/notes/${archForDel.id}`)).status, 404)

  // ---------- P3：捕获 → 任务 → 交付 完成判定 ----------
  assert.deepEqual(await ok('GET', '/tasks/workflow-complete'), { completed: false })
  const inbox = await ok('POST', '/inbox', { content: 'synthetic capture for workflow completion' }, 201, { 'Idempotency-Key': randomUUID() })
  const converted = await ok('POST', `/inbox/${inbox.id}/convert`, { version: inbox.version, targetKind: 'task', title: 'I635 captured task' }, 200, { 'Idempotency-Key': randomUUID() })
  const capturedTaskId = Number(converted.taskId)
  assert.ok(capturedTaskId > 0)
  assert.deepEqual(await ok('GET', '/tasks/workflow-complete'), { completed: false }, 'captured only, not delivered yet')
  const capturedTask = await ok('GET', `/tasks/${capturedTaskId}`)
  await ok('POST', `/tasks/${capturedTaskId}/submit`, { version: capturedTask.version, summary: 'delivered from capture' })
  assert.deepEqual(await ok('GET', '/tasks/workflow-complete'), { completed: true })
}
