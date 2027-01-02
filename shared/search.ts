export const defaultScopes = ['notes', 'assets', 'services', 'monitoring', 'tasks', 'inbox', 'projects'] as const
export const searchScopes = [...defaultScopes, 'mail'] as const
export type SearchScope = typeof searchScopes[number]
export type SearchRequest = { q: string; scopes?: readonly SearchScope[]; cursor?: string; limit?: number }

export type MailTarget = { accountId: number; folder: string; uid: number }
export type SearchItem = { label: string; exactId?: true } & (
  | { kind: 'note'; id: number; noteScope?: 'normal' | 'project_only'; projects?: Array<{ id: number; name: string; archived: boolean }> }
  | { kind: 'asset' | 'monitor'; id: number }
  | { kind: 'task'; id: number; status: string; project?: { id: number; name: string } }
  | { kind: 'inbox'; id: number; status: string }
  | { kind: 'project'; id: number; archived: boolean }
  | { kind: 'incident'; id: number; monitorId: number }
  | { kind: 'service'; id: string }
  | ({ kind: 'mail' } & MailTarget)
)
export type SearchGroup = { scope: SearchScope; items: SearchItem[]; nextCursor: string | null }
export type SearchResponse = { groups: SearchGroup[] }
