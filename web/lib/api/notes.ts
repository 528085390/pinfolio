import { request, requestPage, type PageResult } from './http'
import type { Tag } from './types'

/** 便签里引用的附件（服务端 hydrate 出来的元数据，渲染时用） */
export type NoteAttachment = { id: number; kind: string; mime: string; name: string; bytes: number }

export type NoteScope = 'normal' | 'project_only'
export type NoteScopeFilter = NoteScope | 'all'
export type NoteProjectRef = { id: number; name: string; archived: boolean }

export type Note = {
  version: number
  id: number; content: string; pinned: boolean; archived: boolean; done: boolean; assetId: number | null
  scope: NoteScope
  projects: NoteProjectRef[]
  createdAt: string; updatedAt: string; tags: Tag[]; asset: { id: number; name: string; kind: string } | null
  attachments: NoteAttachment[]
}

export type NoteListParams = {
  q?: string; tag?: string; pinned?: string; archived?: string; done?: string; scope?: NoteScopeFilter; assetId?: number
  limit?: number; offset?: number
}

export type BatchScopeItemResult =
  | { id: number; ok: true; scope: NoteScope; previousScope: NoteScope; version: number; projects: NoteProjectRef[] }
  | { id: number; ok: false; code: 'not_found' | 'conflict' | 'no_active_project' | 'note_archived' | 'invalid'; error: string; currentVersion?: number }

export type BatchScopeResult = {
  scope: NoteScope
  results: BatchScopeItemResult[]
  summary: { total: number; succeeded: number; failed: number }
}

function buildNotesQuery(p: NoteListParams): string {
  const s = new URLSearchParams()
  if (p.q) s.set('q', p.q)
  if (p.tag) s.set('tag', p.tag)
  if (p.pinned) s.set('pinned', p.pinned)
  if (p.done) s.set('done', p.done)
  if (p.archived) s.set('archived', p.archived)
  if (p.scope) s.set('scope', p.scope)
  if (p.assetId) s.set('assetId', String(p.assetId))
  if (p.limit !== undefined) s.set('limit', String(p.limit))
  if (p.offset !== undefined) s.set('offset', String(p.offset))
  return s.toString()
}

export const notesApi = {
  get: (id: number) => request<Note>('/notes/' + id),
  list: (p: NoteListParams) => request<Note[]>('/notes?' + buildNotesQuery(p)),
  listPage: (p: NoteListParams): Promise<PageResult<Note>> => requestPage<Note>('/notes?' + buildNotesQuery(p)),
  create: (b: { content: string; pinned?: boolean; done?: boolean; assetId?: number | null }) =>
    request<Note>('/notes', { method: 'POST', body: JSON.stringify(b) }),
  update: (id: number, b: any) => request<Note>('/notes/' + id, { method: 'PATCH', body: JSON.stringify(b) }),
  batchScope: (scope: NoteScope, items: Array<{ id: number; version?: number }>) =>
    request<BatchScopeResult>('/notes/scope-batch', { method: 'POST', body: JSON.stringify({ scope, items }) }),
  remove: (id: number, version?: number) =>
    request<{ ok: boolean }>('/notes/' + id + (version !== undefined ? '?version=' + version + '&confirm=permanent' : ''), { method: 'DELETE' }),
}
