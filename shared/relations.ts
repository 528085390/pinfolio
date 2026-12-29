export const kinds = ['note','task','project','service','host','asset','monitor','event','inbox'] as const
export type Kind = typeof kinds[number]
export type ResourceRef = { kind: Kind; id: string | number }
export type Resource = {
  stableRef: ResourceRef
  title: string | null
  status: string
  archived?: boolean
  ledgerOnly?: boolean
}
export type Projection = 'membership' | 'deployment' | 'monitoring' | 'inventory' | 'dependency' |
  'source' | 'result' | 'eventTask' | 'eventSource'
export type Direction = 'in' | 'out' | 'both'
export type Relation = Resource & {
  relationship: Projection
  direction: Direction
  source: ResourceRef
}
export type RelationPage = { items: Relation[]; nextCursor: string | null }
