// 个人保存视图与首页自定义组件的共享契约（纯类型与常量，前后端共用）。

export const VIEW_RESOURCE_KINDS = ['task', 'note', 'inbox', 'asset', 'monitor'] as const
export type ViewResourceKind = (typeof VIEW_RESOURCE_KINDS)[number]

export const VIEW_ICON_KEYS = [
  'list',
  'star',
  'clock',
  'flag',
  'tag',
  'bookmark',
  'folder',
  'activity',
  'inbox',
  'package',
  'check',
  'calendar',
  'alert',
  'zap',
] as const
export type ViewIconKey = (typeof VIEW_ICON_KEYS)[number]

export const WIDGET_PRESENTATIONS = ['list', 'compact'] as const
export type WidgetPresentation = (typeof WIDGET_PRESENTATIONS)[number]

export const MAX_DASHBOARD_WIDGETS = 12
export const DEFAULT_WIDGET_LIMIT = 5
export const MAX_WIDGET_LIMIT = 20
export const MAX_VIEW_RESULTS_LIMIT = 50
export const DEFAULT_VIEW_RESULTS_LIMIT = 20
export const FILTER_SCHEMA_VERSION = 1

export const TASK_VIEW_STATUSES = ['todo', 'doing', 'in_review', 'done', 'cancelled'] as const
export const TASK_VIEW_PRIORITIES = ['high', 'normal', 'low'] as const
export const TASK_DUE_PRESETS = ['today', 'this_week', 'next7d', 'next30d', 'overdue', 'undated'] as const
export const TASK_VIEW_SORTS = ['queue', 'newest', 'due_asc', 'due_desc', 'submitted_desc', 'updated_desc'] as const

export const NOTE_VIEW_SORTS = ['default', 'newest', 'updated_desc'] as const
export const NOTE_VIEW_SCOPES = ['normal', 'project_only', 'all'] as const

export const INBOX_VIEW_STATUSES = ['pending', 'converted', 'dismissed', 'all'] as const
export const INBOX_VIEW_SOURCES = ['web', 'link', 'text', 'agent', 'api'] as const
export const INBOX_VIEW_PRIORITIES = ['low', 'normal', 'high'] as const
export const INBOX_DATE_PRESETS = ['today', 'this_week', 'last7d', 'last30d'] as const
export const INBOX_VIEW_SORTS = ['captured_desc', 'captured_asc', 'priority_desc'] as const

export const ASSET_VIEW_STATUSES = ['active', 'idle', 'retired'] as const
export const ASSET_EXPIRY_PRESETS = ['overdue', 'today', 'this_week', 'next7d', 'next30d', 'undated', 'invalid'] as const
export const ASSET_VIEW_SORTS = ['status_updated_desc', 'expires_asc', 'expires_desc', 'updated_desc', 'newest'] as const

export const MONITOR_VIEW_STATES = ['up', 'down', 'missing', 'pending', 'waiting_first', 'paused', 'unknown'] as const
export const MONITOR_VIEW_TYPES = ['http', 'port', 'ssh', 'push', 'keyword', 'json-query', 'grpc', 'real-browser', 'ping', 'dns'] as const
export const MONITOR_VIEW_SORTS = ['status_severity', 'name_asc', 'id_asc', 'id_desc'] as const

export const DEFAULT_SORT_BY_KIND: Record<ViewResourceKind, string> = {
  task: 'queue',
  note: 'default',
  inbox: 'captured_desc',
  asset: 'status_updated_desc',
  monitor: 'status_severity',
}

export const ALLOWED_SORTS_BY_KIND: Record<ViewResourceKind, readonly string[]> = {
  task: TASK_VIEW_SORTS,
  note: NOTE_VIEW_SORTS,
  inbox: INBOX_VIEW_SORTS,
  asset: ASSET_VIEW_SORTS,
  monitor: MONITOR_VIEW_SORTS,
}

export type TypedAssigneeFilter =
  | { kind: 'owner' }
  | { kind: 'agent'; id: number }

export type TaskViewFilter = {
  statuses?: (typeof TASK_VIEW_STATUSES)[number][]
  priorities?: (typeof TASK_VIEW_PRIORITIES)[number][]
  assignee?: TypedAssigneeFilter
  projectId?: number
  blocked?: boolean
  dueMode?: 'relative' | 'fixed'
  duePreset?: (typeof TASK_DUE_PRESETS)[number]
  dueFrom?: string
  dueTo?: string
  q?: string
}

export type NoteViewFilter = {
  tagIds?: number[]
  archived?: '0' | '1' | 'all'
  done?: '0' | '1' | 'all'
  scope?: (typeof NOTE_VIEW_SCOPES)[number]
  pinned?: boolean
  assetId?: number
  q?: string
}

export type InboxViewFilter = {
  status?: (typeof INBOX_VIEW_STATUSES)[number]
  sourceType?: (typeof INBOX_VIEW_SOURCES)[number]
  priority?: (typeof INBOX_VIEW_PRIORITIES)[number]
  tags?: string[]
  space?: TypedAssigneeFilter
  dateMode?: 'relative' | 'fixed'
  datePreset?: (typeof INBOX_DATE_PRESETS)[number]
  dateFrom?: string
  dateTo?: string
  q?: string
}

export type AssetViewFilter = {
  statuses?: (typeof ASSET_VIEW_STATUSES)[number][]
  kind?: string
  tagIds?: number[]
  expiryMode?: 'relative' | 'fixed'
  expiryPreset?: (typeof ASSET_EXPIRY_PRESETS)[number]
  expiryFrom?: string
  expiryTo?: string
  q?: string
}

export type MonitorViewFilter = {
  states?: (typeof MONITOR_VIEW_STATES)[number][]
  groups?: string[]
  type?: (typeof MONITOR_VIEW_TYPES)[number]
  q?: string
}

export type ViewFilter =
  | TaskViewFilter
  | NoteViewFilter
  | InboxViewFilter
  | AssetViewFilter
  | MonitorViewFilter

export type ViewFilterIssue = {
  code: 'missing_tag' | 'missing_project' | 'archived_project' | 'missing_agent' | 'inactive_agent' | 'missing_asset'
  field: string
  refId: number
  severity: 'error' | 'warning'
  label?: string
}

export type ResolvedWindow = {
  mode: 'relative' | 'fixed'
  preset?: string
  today: string
  timeZone: string
  dateFrom?: string
  dateTo?: string
  startIso?: string
  endIso?: string
  nowIso: string
}

export type SavedViewDto = {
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
  issues: ViewFilterIssue[]
  stale: boolean
  resolvedRefs?: {
    tags?: Array<{ id: number; name: string; color?: string }>
    project?: { id: number; name: string; archived: boolean }
    agent?: { id: number; name: string; active: boolean }
    asset?: { id: number; name: string }
  }
}

export type DashboardWidgetDto = {
  id: number
  viewId: number
  layoutOrder: number
  presentation: WidgetPresentation
  limit: number
  version: number
  createdAt: string
  updatedAt: string
  view: SavedViewDto
}

export type DashboardLayoutDto = {
  version: number
  maxWidgets: number
  widgets: DashboardWidgetDto[]
}

export type ViewResultResponse<T = Record<string, unknown>> = {
  view: SavedViewDto
  items: T[]
  matches?: boolean
  total: number
  totalExact: boolean
  hasMore: boolean
  nextCursor: string | null
  asOf: string
  timeZone: string
  resolvedWindow: ResolvedWindow | null
  issues: ViewFilterIssue[]
  stale: boolean
}
