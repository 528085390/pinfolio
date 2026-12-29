import {
  ALLOWED_SORTS_BY_KIND,
  ASSET_EXPIRY_PRESETS,
  ASSET_VIEW_STATUSES,
  DEFAULT_SORT_BY_KIND,
  DEFAULT_VIEW_RESULTS_LIMIT,
  DEFAULT_WIDGET_LIMIT,
  FILTER_SCHEMA_VERSION,
  INBOX_DATE_PRESETS,
  INBOX_VIEW_PRIORITIES,
  INBOX_VIEW_SOURCES,
  INBOX_VIEW_STATUSES,
  MAX_DASHBOARD_WIDGETS,
  MAX_VIEW_RESULTS_LIMIT,
  MAX_WIDGET_LIMIT,
  MONITOR_VIEW_STATES,
  MONITOR_VIEW_TYPES,
  NOTE_VIEW_SCOPES,
  TASK_DUE_PRESETS,
  TASK_VIEW_PRIORITIES,
  TASK_VIEW_STATUSES,
  VIEW_ICON_KEYS,
  VIEW_RESOURCE_KINDS,
  WIDGET_PRESENTATIONS,
  type AssetViewFilter,
  type InboxViewFilter,
  type MonitorViewFilter,
  type NoteViewFilter,
  type TaskViewFilter,
  type TypedAssigneeFilter,
  type ViewFilter,
  type ViewIconKey,
  type ViewResourceKind,
  type WidgetPresentation,
} from '../../../../shared/views.js'
import { validDay } from '../../../../shared/expiry.js'
import { ConflictError, ValidationError } from '../../../shared/domain/errors.js'

export type JsonRecord = Record<string, unknown>

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function invalid(msg = 'Invalid saved view input'): never {
  throw new ValidationError(msg)
}

export function conflict(msg = 'Saved view changed. Refresh before continuing.'): never {
  throw new ConflictError(msg)
}

function asRecord(input: unknown, msg = 'Expected JSON object'): JsonRecord {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid(msg)
  for (const key of Object.keys(input)) {
    if (FORBIDDEN_KEYS.has(key)) invalid('Forbidden key')
  }
  return input as JsonRecord
}

function checkAllowedKeys(input: JsonRecord, allowed: readonly string[]) {
  const allowSet = new Set(allowed)
  for (const key of Object.keys(input)) {
    if (!allowSet.has(key)) invalid(`Unknown field: ${key}`)
  }
}

export function parsePositiveInt(value: unknown, field = 'id'): number {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) invalid(`Invalid ${field}`)
    return value
  }
  if (typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value)) {
    const n = Number(value)
    if (Number.isSafeInteger(n) && n > 0) return n
  }
  invalid(`Invalid ${field}`)
}

function parseNonNegInt(value: unknown, field: string): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000) {
    return value
  }
  invalid(`Invalid ${field}`)
}

export function parseText(value: unknown, max: number, required = false, field = 'text'): string {
  if (typeof value !== 'string' || value.length > max || /[\0\uD800-\uDFFF]/u.test(value)) {
    invalid(`Invalid ${field}`)
  }
  const trimmed = value.trim()
  if (required && !trimmed) invalid(`Invalid ${field}`)
  return trimmed
}

function parseEnum<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    invalid(`Invalid ${field}`)
  }
  return value as T
}

function parseEnumArray<T extends string>(value: unknown, allowed: readonly T[], max: number, field: string): T[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > max) invalid(`Invalid ${field}`)
  const out: T[] = []
  const seen = new Set<string>()
  for (const item of value) {
    const v = parseEnum(item, allowed, field)
    if (!seen.has(v)) {
      seen.add(v)
      out.push(v)
    }
  }
  return out
}

function parseIdArray(value: unknown, max: number, field: string): number[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > max) invalid(`Invalid ${field}`)
  const out: number[] = []
  const seen = new Set<number>()
  for (const item of value) {
    const n = parsePositiveInt(item, field)
    if (!seen.has(n)) {
      seen.add(n)
      out.push(n)
    }
  }
  return out
}

function parseStringArray(value: unknown, maxItems: number, maxLen: number, field: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > maxItems) invalid(`Invalid ${field}`)
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    const s = parseText(item, maxLen, true, field)
    if (!seen.has(s)) {
      seen.add(s)
      out.push(s)
    }
  }
  return out
}

function parseDay(value: unknown, field: string): string {
  const s = parseText(value, 10, true, field)
  if (!validDay(s)) invalid(`Invalid ${field}`)
  return s
}

function parseTypedAssignee(value: unknown, field: string): TypedAssigneeFilter {
  const rec = asRecord(value, `Invalid ${field}`)
  const kind = parseEnum(rec.kind, ['owner', 'agent'] as const, field)
  if (kind === 'owner') {
    checkAllowedKeys(rec, ['kind'])
    return { kind: 'owner' }
  }
  checkAllowedKeys(rec, ['kind', 'id'])
  return { kind: 'agent', id: parsePositiveInt(rec.id, field) }
}

function parseBool(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') invalid(`Invalid ${field}`)
  return value
}

export function parseIcon(value: unknown): ViewIconKey | null {
  if (value === null || value === undefined || value === '') return null
  return parseEnum(value, VIEW_ICON_KEYS, 'icon')
}

export function parseResourceKind(value: unknown): ViewResourceKind {
  return parseEnum(value, VIEW_RESOURCE_KINDS, 'resourceKind')
}

export function parseSort(resourceKind: ViewResourceKind, value: unknown): string {
  if (value === undefined || value === null || value === '') return DEFAULT_SORT_BY_KIND[resourceKind]
  return parseEnum(value, ALLOWED_SORTS_BY_KIND[resourceKind], 'sort')
}

export function parseFilter(resourceKind: ViewResourceKind, raw: unknown): ViewFilter {
  const rec = asRecord(raw ?? {}, 'Invalid filter')

  switch (resourceKind) {
    case 'task': {
      checkAllowedKeys(rec, ['statuses', 'priorities', 'assignee', 'projectId', 'blocked', 'dueMode', 'duePreset', 'dueFrom', 'dueTo', 'q'])
      const out: TaskViewFilter = {}
      if (rec.statuses !== undefined) out.statuses = parseEnumArray(rec.statuses, TASK_VIEW_STATUSES, 5, 'statuses')
      if (rec.priorities !== undefined) out.priorities = parseEnumArray(rec.priorities, TASK_VIEW_PRIORITIES, 3, 'priorities')
      if (rec.assignee !== undefined && rec.assignee !== null) out.assignee = parseTypedAssignee(rec.assignee, 'assignee')
      if (rec.blocked !== undefined) out.blocked = parseBool(rec.blocked, 'blocked')
      if (rec.projectId !== undefined && rec.projectId !== null) out.projectId = parsePositiveInt(rec.projectId, 'projectId')
      if (rec.q !== undefined && rec.q !== null) {
        const q = parseText(rec.q, 200, false, 'q')
        if (q) out.q = q
      }
      const hasPreset = rec.duePreset !== undefined && rec.duePreset !== null
      const hasFixed = (rec.dueFrom !== undefined && rec.dueFrom !== null) || (rec.dueTo !== undefined && rec.dueTo !== null)
      if (hasPreset && hasFixed) invalid('Relative and fixed due date filters are mutually exclusive')
      if (rec.dueMode === 'relative') {
        if (hasFixed || !hasPreset) invalid('Relative due mode requires duePreset only')
        out.dueMode = 'relative'
        out.duePreset = parseEnum(rec.duePreset, TASK_DUE_PRESETS, 'duePreset')
      } else if (rec.dueMode === 'fixed') {
        if (hasPreset || !hasFixed) invalid('Fixed due mode requires dueFrom and/or dueTo only')
        out.dueMode = 'fixed'
        if (rec.dueFrom !== undefined && rec.dueFrom !== null) out.dueFrom = parseDay(rec.dueFrom, 'dueFrom')
        if (rec.dueTo !== undefined && rec.dueTo !== null) out.dueTo = parseDay(rec.dueTo, 'dueTo')
        if (out.dueFrom && out.dueTo && out.dueFrom > out.dueTo) invalid('dueFrom must be <= dueTo')
      } else if (rec.dueMode !== undefined && rec.dueMode !== null) {
        invalid('Invalid dueMode')
      } else if (hasPreset) {
        out.dueMode = 'relative'
        out.duePreset = parseEnum(rec.duePreset, TASK_DUE_PRESETS, 'duePreset')
      } else if (hasFixed) {
        out.dueMode = 'fixed'
        if (rec.dueFrom !== undefined && rec.dueFrom !== null) out.dueFrom = parseDay(rec.dueFrom, 'dueFrom')
        if (rec.dueTo !== undefined && rec.dueTo !== null) out.dueTo = parseDay(rec.dueTo, 'dueTo')
        if (out.dueFrom && out.dueTo && out.dueFrom > out.dueTo) invalid('dueFrom must be <= dueTo')
      }
      return out
    }
    case 'note': {
      checkAllowedKeys(rec, ['tagIds', 'archived', 'done', 'scope', 'pinned', 'assetId', 'q'])
      const out: NoteViewFilter = {}
      if (rec.tagIds !== undefined && rec.tagIds !== null) out.tagIds = parseIdArray(rec.tagIds, 20, 'tagIds')
      if (rec.archived !== undefined && rec.archived !== null) out.archived = parseEnum(rec.archived, ['0', '1', 'all'] as const, 'archived')
      if (rec.done !== undefined && rec.done !== null) out.done = parseEnum(rec.done, ['0', '1', 'all'] as const, 'done')
      if (rec.scope !== undefined && rec.scope !== null) out.scope = parseEnum(rec.scope, NOTE_VIEW_SCOPES, 'scope')
      if (rec.pinned !== undefined && rec.pinned !== null) out.pinned = parseBool(rec.pinned, 'pinned')
      if (rec.assetId !== undefined && rec.assetId !== null) out.assetId = parsePositiveInt(rec.assetId, 'assetId')
      if (rec.q !== undefined && rec.q !== null) {
        const q = parseText(rec.q, 200, false, 'q')
        if (q) out.q = q
      }
      return out
    }
    case 'inbox': {
      checkAllowedKeys(rec, ['status', 'sourceType', 'priority', 'tags', 'space', 'dateMode', 'datePreset', 'dateFrom', 'dateTo', 'q'])
      const out: InboxViewFilter = {}
      if (rec.status !== undefined && rec.status !== null) out.status = parseEnum(rec.status, INBOX_VIEW_STATUSES, 'status')
      if (rec.sourceType !== undefined && rec.sourceType !== null) out.sourceType = parseEnum(rec.sourceType, INBOX_VIEW_SOURCES, 'sourceType')
      if (rec.priority !== undefined && rec.priority !== null) out.priority = parseEnum(rec.priority, INBOX_VIEW_PRIORITIES, 'priority')
      if (rec.tags !== undefined && rec.tags !== null) {
        const cleaned = parseStringArray(rec.tags, 10, 64, 'tags').map((s) => s.replace(/^#/, ''))
        if (cleaned.some((s) => !/^[\p{L}\p{N}_/-]+$/u.test(s))) invalid('Invalid inbox tag')
        out.tags = [...new Set(cleaned)]
      }
      if (rec.space !== undefined && rec.space !== null) out.space = parseTypedAssignee(rec.space, 'space')
      if (rec.q !== undefined && rec.q !== null) {
        const q = parseText(rec.q, 200, false, 'q')
        if (q) out.q = q
      }
      const hasPreset = rec.datePreset !== undefined && rec.datePreset !== null
      const hasFixed = (rec.dateFrom !== undefined && rec.dateFrom !== null) || (rec.dateTo !== undefined && rec.dateTo !== null)
      if (hasPreset && hasFixed) invalid('Relative and fixed date filters are mutually exclusive')
      if (rec.dateMode === 'relative') {
        if (hasFixed || !hasPreset) invalid('Relative date mode requires datePreset only')
        out.dateMode = 'relative'
        out.datePreset = parseEnum(rec.datePreset, INBOX_DATE_PRESETS, 'datePreset')
      } else if (rec.dateMode === 'fixed') {
        if (hasPreset || !hasFixed) invalid('Fixed date mode requires dateFrom and/or dateTo only')
        out.dateMode = 'fixed'
        if (rec.dateFrom !== undefined && rec.dateFrom !== null) out.dateFrom = parseDay(rec.dateFrom, 'dateFrom')
        if (rec.dateTo !== undefined && rec.dateTo !== null) out.dateTo = parseDay(rec.dateTo, 'dateTo')
        if (out.dateFrom && out.dateTo && out.dateFrom > out.dateTo) invalid('dateFrom must be <= dateTo')
      } else if (rec.dateMode !== undefined && rec.dateMode !== null) {
        invalid('Invalid dateMode')
      } else if (hasPreset) {
        out.dateMode = 'relative'
        out.datePreset = parseEnum(rec.datePreset, INBOX_DATE_PRESETS, 'datePreset')
      } else if (hasFixed) {
        out.dateMode = 'fixed'
        if (rec.dateFrom !== undefined && rec.dateFrom !== null) out.dateFrom = parseDay(rec.dateFrom, 'dateFrom')
        if (rec.dateTo !== undefined && rec.dateTo !== null) out.dateTo = parseDay(rec.dateTo, 'dateTo')
        if (out.dateFrom && out.dateTo && out.dateFrom > out.dateTo) invalid('dateFrom must be <= dateTo')
      }
      return out
    }
    case 'asset': {
      checkAllowedKeys(rec, ['statuses', 'kind', 'tagIds', 'expiryMode', 'expiryPreset', 'expiryFrom', 'expiryTo', 'q'])
      const out: AssetViewFilter = {}
      if (rec.statuses !== undefined && rec.statuses !== null) out.statuses = parseEnumArray(rec.statuses, ASSET_VIEW_STATUSES, 3, 'statuses')
      if (rec.kind !== undefined && rec.kind !== null) {
        const k = parseText(rec.kind, 40, false, 'kind')
        if (k) out.kind = k
      }
      if (rec.tagIds !== undefined && rec.tagIds !== null) out.tagIds = parseIdArray(rec.tagIds, 20, 'tagIds')
      if (rec.q !== undefined && rec.q !== null) {
        const q = parseText(rec.q, 200, false, 'q')
        if (q) out.q = q
      }
      const hasPreset = rec.expiryPreset !== undefined && rec.expiryPreset !== null
      const hasFixed = (rec.expiryFrom !== undefined && rec.expiryFrom !== null) || (rec.expiryTo !== undefined && rec.expiryTo !== null)
      if (hasPreset && hasFixed) invalid('Relative and fixed expiry filters are mutually exclusive')
      if (rec.expiryMode === 'relative') {
        if (hasFixed || !hasPreset) invalid('Relative expiry mode requires expiryPreset only')
        out.expiryMode = 'relative'
        out.expiryPreset = parseEnum(rec.expiryPreset, ASSET_EXPIRY_PRESETS, 'expiryPreset')
      } else if (rec.expiryMode === 'fixed') {
        if (hasPreset || !hasFixed) invalid('Fixed expiry mode requires expiryFrom and/or expiryTo only')
        out.expiryMode = 'fixed'
        if (rec.expiryFrom !== undefined && rec.expiryFrom !== null) out.expiryFrom = parseDay(rec.expiryFrom, 'expiryFrom')
        if (rec.expiryTo !== undefined && rec.expiryTo !== null) out.expiryTo = parseDay(rec.expiryTo, 'expiryTo')
        if (out.expiryFrom && out.expiryTo && out.expiryFrom > out.expiryTo) invalid('expiryFrom must be <= expiryTo')
      } else if (rec.expiryMode !== undefined && rec.expiryMode !== null) {
        invalid('Invalid expiryMode')
      } else if (hasPreset) {
        out.expiryMode = 'relative'
        out.expiryPreset = parseEnum(rec.expiryPreset, ASSET_EXPIRY_PRESETS, 'expiryPreset')
      } else if (hasFixed) {
        out.expiryMode = 'fixed'
        if (rec.expiryFrom !== undefined && rec.expiryFrom !== null) out.expiryFrom = parseDay(rec.expiryFrom, 'expiryFrom')
        if (rec.expiryTo !== undefined && rec.expiryTo !== null) out.expiryTo = parseDay(rec.expiryTo, 'expiryTo')
        if (out.expiryFrom && out.expiryTo && out.expiryFrom > out.expiryTo) invalid('expiryFrom must be <= expiryTo')
      }
      return out
    }
    case 'monitor': {
      checkAllowedKeys(rec, ['states', 'groups', 'type', 'q'])
      const out: MonitorViewFilter = {}
      if (rec.states !== undefined && rec.states !== null) out.states = parseEnumArray(rec.states, MONITOR_VIEW_STATES, 7, 'states')
      if (rec.groups !== undefined && rec.groups !== null) out.groups = parseStringArray(rec.groups, 20, 120, 'groups')
      if (rec.type !== undefined && rec.type !== null) out.type = parseEnum(rec.type, MONITOR_VIEW_TYPES, 'type')
      if (rec.q !== undefined && rec.q !== null) {
        const q = parseText(rec.q, 200, false, 'q')
        if (q) out.q = q
      }
      return out
    }
  }
}

export function parseMoveView(raw: unknown) {
  const rec = asRecord(raw)
  checkAllowedKeys(rec, ['version', 'neighborId', 'neighborVersion', 'direction'])
  return {
    version: parsePositiveInt(rec.version, 'version'),
    neighborId: parsePositiveInt(rec.neighborId, 'neighborId'),
    neighborVersion: parsePositiveInt(rec.neighborVersion, 'neighborVersion'),
    direction: parseEnum(rec.direction, ['before', 'after'] as const, 'direction'),
  }
}

export type MoveViewInput = ReturnType<typeof parseMoveView>

export type CreateViewInput = {
  name: string
  icon: ViewIconKey | null
  resourceKind: ViewResourceKind
  filterSchemaVersion: 1
  filter: ViewFilter
  sort: string
  pinned: boolean
  favorite: boolean
  position: number
}

export function parseCreateView(raw: unknown): CreateViewInput {
  const rec = asRecord(raw)
  checkAllowedKeys(rec, ['name', 'icon', 'resourceKind', 'filterSchemaVersion', 'filter', 'sort', 'pinned', 'favorite', 'position'])
  if (rec.filterSchemaVersion !== undefined && rec.filterSchemaVersion !== FILTER_SCHEMA_VERSION) {
    invalid('Unsupported filterSchemaVersion')
  }
  const resourceKind = parseResourceKind(rec.resourceKind)
  return {
    name: parseText(rec.name, 120, true, 'name'),
    icon: parseIcon(rec.icon),
    resourceKind,
    filterSchemaVersion: 1,
    filter: parseFilter(resourceKind, rec.filter),
    sort: parseSort(resourceKind, rec.sort),
    pinned: rec.pinned === undefined ? false : parseBool(rec.pinned, 'pinned'),
    favorite: rec.favorite === undefined ? false : parseBool(rec.favorite, 'favorite'),
    position: rec.position === undefined ? 0 : parseNonNegInt(rec.position, 'position'),
  }
}

export type UpdateViewPatch = {
  version: number
  name?: string
  icon?: ViewIconKey | null
  filter?: ViewFilter
  sort?: string
  pinned?: boolean
  favorite?: boolean
  position?: number
}

export function parseUpdateView(raw: unknown, currentKind: ViewResourceKind): UpdateViewPatch {
  const rec = asRecord(raw)
  checkAllowedKeys(rec, ['version', 'name', 'icon', 'filter', 'sort', 'pinned', 'favorite', 'position'])
  const patch: UpdateViewPatch = { version: parsePositiveInt(rec.version, 'version') }
  if ('name' in rec) patch.name = parseText(rec.name, 120, true, 'name')
  if ('icon' in rec) patch.icon = parseIcon(rec.icon)
  if ('filter' in rec) patch.filter = parseFilter(currentKind, rec.filter)
  if ('sort' in rec) patch.sort = parseSort(currentKind, rec.sort)
  if ('pinned' in rec) patch.pinned = parseBool(rec.pinned, 'pinned')
  if ('favorite' in rec) patch.favorite = parseBool(rec.favorite, 'favorite')
  if ('position' in rec) patch.position = parseNonNegInt(rec.position, 'position')
  if (Object.keys(patch).length < 2) invalid('No fields to update')
  return patch
}

export type PreviewViewInput = {
  resourceKind: ViewResourceKind
  filter: ViewFilter
  sort: string
  limit: number
}

export function parsePreviewView(raw: unknown): PreviewViewInput {
  const rec = asRecord(raw)
  checkAllowedKeys(rec, ['resourceKind', 'filter', 'sort', 'limit'])
  const resourceKind = parseResourceKind(rec.resourceKind)
  const limit = rec.limit === undefined ? DEFAULT_WIDGET_LIMIT : parsePositiveInt(rec.limit, 'limit')
  if (limit > MAX_WIDGET_LIMIT) invalid(`limit must be <= ${MAX_WIDGET_LIMIT}`)
  return {
    resourceKind,
    filter: parseFilter(resourceKind, rec.filter),
    sort: parseSort(resourceKind, rec.sort),
    limit,
  }
}

export type ViewCursor = { asOf: number; id: number; fingerprint: string }

export function staleCursor(): never {
  throw new ConflictError('View results changed. Refresh from the first page.', { code: 'view_cursor_stale' })
}

export function parseResultsQuery(raw: Record<string, string | undefined>): { limit: number; cursor?: ViewCursor; checkId?: number } {
  for (const key of Object.keys(raw)) {
    if (key !== 'limit' && key !== 'cursor' && key !== 'checkId') invalid(`Unknown query parameter: ${key}`)
  }
  const limit = raw.limit === undefined || raw.limit === ''
    ? DEFAULT_VIEW_RESULTS_LIMIT
    : parsePositiveInt(raw.limit, 'limit')
  if (limit > MAX_VIEW_RESULTS_LIMIT) invalid(`limit must be <= ${MAX_VIEW_RESULTS_LIMIT}`)
  let cursor: ViewCursor | undefined
  if (raw.cursor !== undefined) {
    if (/^o:\d{1,7}$/.test(raw.cursor)) staleCursor()
    const m = /^sv1:(\d{1,15}):([1-9]\d{0,15}):([A-Za-z0-9_-]{43})$/.exec(raw.cursor)
    if (!m) invalid('Invalid cursor')
    cursor = { asOf: Number(m[1]), id: parsePositiveInt(m[2], 'cursor'), fingerprint: m[3] }
  }
  return { limit, cursor, ...(raw.checkId !== undefined ? { checkId: parsePositiveInt(raw.checkId, 'checkId') } : {}) }
}

export type PutDashboardWidgetInput = {
  viewId: number
  layoutOrder: number
  presentation: WidgetPresentation
  limit: number
}

export type PutDashboardLayoutInput = {
  version: number
  widgets: PutDashboardWidgetInput[]
}

export function parsePutDashboardLayout(raw: unknown): PutDashboardLayoutInput {
  const rec = asRecord(raw)
  checkAllowedKeys(rec, ['version', 'widgets'])
  const version = parsePositiveInt(rec.version, 'version')
  if (!Array.isArray(rec.widgets)) invalid('widgets must be an array')
  if (rec.widgets.length > MAX_DASHBOARD_WIDGETS) {
    invalid(`Dashboard supports at most ${MAX_DASHBOARD_WIDGETS} widgets`)
  }
  const seen = new Set<number>()
  const widgets: PutDashboardWidgetInput[] = []
  for (let i = 0; i < rec.widgets.length; i++) {
    const item = asRecord(rec.widgets[i], 'Invalid widget')
    checkAllowedKeys(item, ['viewId', 'layoutOrder', 'presentation', 'limit'])
    const viewId = parsePositiveInt(item.viewId, 'viewId')
    if (seen.has(viewId)) invalid('Duplicate viewId in dashboard layout')
    seen.add(viewId)
    const presentation = item.presentation === undefined
      ? 'list'
      : parseEnum(item.presentation, WIDGET_PRESENTATIONS, 'presentation')
    const limit = item.limit === undefined ? DEFAULT_WIDGET_LIMIT : parsePositiveInt(item.limit, 'limit')
    if (limit > MAX_WIDGET_LIMIT) invalid(`Widget limit must be <= ${MAX_WIDGET_LIMIT}`)
    const layoutOrder = item.layoutOrder === undefined ? i : parseNonNegInt(item.layoutOrder, 'layoutOrder')
    widgets.push({ viewId, layoutOrder, presentation, limit })
  }
  widgets.sort((a, b) => a.layoutOrder - b.layoutOrder)
  return { version, widgets }
}
