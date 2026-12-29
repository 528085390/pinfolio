export const kinds = ['note','task','project','service','host','asset','monitor','event','inbox'] as const
export type Kind = typeof kinds[number]
export type ResourceRef = { kind: Kind; id: string | number }
export type Resource = {
  stableRef: ResourceRef
  title: string | null
  status: string
  archived?: boolean
  ledgerOnly?: boolean
  context?: string
}
export type Projection = 'membership' | 'deployment' | 'monitoring' | 'inventory' | 'dependency' |
  'source' | 'result' | 'eventTask' | 'eventSource' | 'capture'
export type Direction = 'in' | 'out' | 'both'
export const manualTypes = ['related','documents','references'] as const
export type ManualType = typeof manualTypes[number]
export type EdgeInput = { fromRef: ResourceRef; toRef: ResourceRef; relationType: ManualType }
export type ManualEdge = EdgeInput & { id: number; version: number; createdAt: string; createdBy: 'owner'; origin: 'manual' }
export type Relation = Resource & {
  relationship: Projection | ManualType
  edge?: ManualEdge
  direction: Direction
  source: ResourceRef
}
export type RelationPage = { items: Relation[]; nextCursor: string | null }
