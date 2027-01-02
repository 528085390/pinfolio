import { createHash } from 'node:crypto'
import { defaultScopes, searchScopes, type SearchItem, type SearchScope } from '../../../../shared/search.js'

export type Position =
  | { kind: 'note' | 'asset' | 'monitor' | 'incident' | 'task' | 'inbox' | 'project'; id: number }
  | { kind: 'service'; id: string }
  | { kind: 'mail'; accountId: number; folder: string; uid: number }

const idScopes = {
  note: 'notes', asset: 'assets', service: 'services', monitor: 'monitoring', incident: 'monitoring',
  task: 'tasks', inbox: 'inbox', project: 'projects',
} as const satisfies Record<Exclude<Position['kind'], 'mail'>, SearchScope>

type IdMatch = { id: number; kind?: keyof typeof idScopes }
export type SearchFilter = IdMatch | { term: string; excludeId?: number }
export interface SearchIndex {
  find(scope: SearchScope, filter: SearchFilter, take: number, after?: Position): Promise<SearchItem[]>
}

function isIdKind(kind: unknown): kind is keyof typeof idScopes {
  return typeof kind === 'string' && Object.hasOwn(idScopes, kind)
}

function resourceId(term: string): IdMatch | undefined {
  const match = /^(?:#|([a-z]+):)?([1-9]\d*)$/i.exec(term)
  if (!match || !positive(Number(match[2]))) return
  const kind = match[1]?.toLowerCase()
  if (kind === undefined || isIdKind(kind)) return { id: Number(match[2]), kind }
}

function positive(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0
}

function validText(s: unknown): s is string {
  return typeof s === 'string' && !s.includes('\0') && !/[\uD800-\uDFFF]/u.test(s)
}

function fingerprint(q: string) {
  return createHash('sha256').update(q).digest('base64url')
}

// 只带排序键，不把标题、正文或查询原文放进游标。游标不是授权凭据。
export function cursorFor(q: string, item: Position) {
  const key = item.kind === 'mail' ? [item.accountId, item.folder, item.uid] : [item.id]
  return Buffer.from(JSON.stringify([fingerprint(q), item.kind, ...key])).toString('base64url')
}

function decode(cursor: unknown, scope: SearchScope, q: string): Position | undefined {
  if (typeof cursor !== 'string' || cursor.length > 16384 || !/^[\w-]+$/.test(cursor)) return
  let data
  try { data = JSON.parse(Buffer.from(cursor, 'base64url').toString()) } catch { return }
  if (!Array.isArray(data)) return
  const [, kind, id, folder, uid] = data
  let key: Position | undefined
  if (scope === 'mail' && kind === 'mail' && positive(id) && validText(folder) && folder && positive(uid))
    key = { kind, accountId: id, folder, uid }
  if (scope === 'services' && kind === 'service' && validText(id) && id) key = { kind, id }
  if (positive(id) && isIdKind(kind) && kind !== 'service' && idScopes[kind] === scope) key = { kind, id }
  if (key && cursorFor(q, key) === cursor) return key
}

export function parseSearch(input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    Object.keys(input).some(k => !['q', 'scopes', 'limit', 'cursor'].includes(k))) return
  const { q, scopes = defaultScopes, limit = 5, cursor } = input as Record<string, unknown>
  if (!validText(q) || q.length > 200 || !positive(limit) || limit > 50) return
  if (!Array.isArray(scopes) || !scopes.length || scopes.length > searchScopes.length ||
    !scopes.every(s => searchScopes.includes(s)) || new Set(scopes).size !== scopes.length) return
  const term = q.trim()
  const after = cursor === undefined ? undefined : decode(cursor, scopes[0], term)
  if (cursor !== undefined && (!term || !after || scopes.length !== 1)) return
  const exact = resourceId(term)
  const exactScope = exact?.kind && idScopes[exact.kind]
  return { term, scopes: scopes as SearchScope[], limit, after, exact, exactScope }
}
