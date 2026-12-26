export const defaultScopes = ['notes', 'assets', 'services', 'monitoring'] as const
export const searchScopes = [...defaultScopes, 'mail'] as const
export type SearchScope = typeof searchScopes[number]
export type SearchRequest = { q: string; scopes?: readonly SearchScope[]; cursor?: string; limit?: number }

export type MailTarget = { accountId: number; folder: string; uid: number }
export type SearchItem = { label: string } & (
  | { kind: 'note' | 'asset' | 'monitor'; id: number }
  | { kind: 'incident'; id: number; monitorId: number }
  | { kind: 'service'; id: string }
  | ({ kind: 'mail' } & MailTarget)
)
export type SearchGroup = { scope: SearchScope; items: SearchItem[]; nextCursor: string | null }
export type SearchResponse = { groups: SearchGroup[] }
