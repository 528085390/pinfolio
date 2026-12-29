import type {
  ResolvedWindow,
  SavedViewDto,
  ViewFilter,
  ViewFilterIssue,
  ViewIconKey,
  ViewResourceKind,
  WidgetPresentation,
} from '../../../../shared/views.js'
import type { CreateViewInput, MoveViewInput, PutDashboardWidgetInput, UpdateViewPatch, ViewCursor } from './saved-view.js'

export type SavedViewRow = {
  id: number
  name: string
  icon: ViewIconKey | null
  resourceKind: ViewResourceKind
  filterSchemaVersion: 1
  filter: ViewFilter
  sort: string
  pinned: boolean
  favorite: boolean
  position: number
  version: number
  createdAt: string
  updatedAt: string
}

export type DashboardWidgetRow = {
  id: number
  viewId: number
  layoutOrder: number
  presentation: WidgetPresentation
  limit: number
  version: number
  createdAt: string
  updatedAt: string
}

export type ResolvedRefSummary = NonNullable<SavedViewDto['resolvedRefs']>

export type QueryPortResult = {
  items: Record<string, unknown>[]
  total: number
  matches?: boolean
  totalExact: boolean
  hasMore: boolean
  nextCursor: string | null
  resolvedWindow: ResolvedWindow | null
  issues: ViewFilterIssue[]
  stale: boolean
  resolvedRefs: ResolvedRefSummary
}

export interface SavedViewsStore {
  listViews(resourceKind?: ViewResourceKind): Promise<SavedViewRow[]>
  getView(id: number): Promise<SavedViewRow | null>
  createView(input: CreateViewInput, nowIso: string): Promise<SavedViewRow>
  updateView(id: number, patch: UpdateViewPatch, nowIso: string): Promise<SavedViewRow>
  moveView(id: number, input: MoveViewInput, nowIso: string): Promise<void>
  deleteView(id: number, version: number): Promise<void>
  getDashboardLayout(): Promise<{ version: number; widgets: DashboardWidgetRow[] }>
  putDashboardLayout(expectedVersion: number, widgets: PutDashboardWidgetInput[], nowIso: string): Promise<{ version: number; widgets: DashboardWidgetRow[] }>
}

export interface ViewQueryPort {
  inspectRefs(resourceKind: ViewResourceKind, filter: ViewFilter, now?: Date): Promise<{
    issues: ViewFilterIssue[]
    stale: boolean
    resolvedRefs: ResolvedRefSummary
  }>
  executeQuery(spec: {
    resourceKind: ViewResourceKind
    filter: ViewFilter
    sort: string
    limit: number
    view?: Pick<SavedViewRow, 'id' | 'version'>
    cursor?: ViewCursor
    checkId?: number
    now: Date
    timeZone: string
  }): Promise<QueryPortResult>
}
