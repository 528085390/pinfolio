export type IncidentEnd = 'recovered' | 'reported' | 'maintenance' | 'paused' | 'deleted' | 'reconfigured'
export type IncidentKind = 'down' | 'missing'
export type IncidentFilter = 'all' | 'open' | 'closed'

export interface Incident {
  id: number
  monitorId: number
  kind: IncidentKind
  state: 'open' | 'closed'
  openedAt: string
  lastAt: string
  occurrences: number
  endedAt: string | null
  endReason: IncidentEnd | null
  noteId: number | null
}

export type IncidentPage = { items: Incident[]; nextCursor: number | null }
export type IncidentDetail = Incident & {
  timeline: Array<{ event: 'opened' | 'last' | IncidentEnd; at: string }>
  note: { id: number; content: string } | null
}
