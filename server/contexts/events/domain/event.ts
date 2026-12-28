import { ConflictError, ValidationError } from '../../../shared/domain/errors.js'

export type Row = Record<string, unknown>

export const EVENT_SOURCES = [
  { source: 'monitor', label: 'Monitor incidents', supported: true },
  { source: 'task', label: 'Task overdue', supported: true },
  { source: 'backup', label: 'Backup', supported: false },
  { source: 'asset', label: 'Asset expiry', supported: false },
  { source: 'host', label: 'Host metrics', supported: false },
] as const

export const SUPPORTED_SOURCES = ['monitor', 'task'] as const
export const ALL_SOURCE_NAMES = ['monitor', 'task', 'backup', 'asset', 'host'] as const
export const EVENT_TYPES = ['monitor.incident.opened', 'monitor.incident.closed', 'task.overdue'] as const
export const EVENT_SEVERITIES = ['info', 'warning', 'critical'] as const
export const HANDLING_STATUSES = ['new', 'acknowledged', 'resolved'] as const
export const START_MODES = ['now', 'earliest', 'from_seq'] as const

export type EventSeverity = typeof EVENT_SEVERITIES[number]
export type HandlingStatus = typeof HANDLING_STATUSES[number]
export type StartMode = typeof START_MODES[number]

const HANDLING_RANK: Record<HandlingStatus, number> = {
  new: 0,
  acknowledged: 1,
  resolved: 2,
}

export function positive(value: unknown, label = 'Expected positive integer'): number {
  if (typeof value !== 'number' && typeof value !== 'string') throw new ValidationError(label)
  const n = Number(value)
  if (!Number.isSafeInteger(n) || n < 1 || String(n) !== String(value)) throw new ValidationError(label)
  return n
}

export function nonNegative(value: unknown, label = 'Expected non-negative integer'): number {
  if (typeof value !== 'number' && typeof value !== 'string') throw new ValidationError(label)
  const n = Number(value)
  if (!Number.isSafeInteger(n) || n < 0 || String(n) !== String(value)) throw new ValidationError(label)
  return n
}

export function cleanText(value: unknown, max: number, required = false): string {
  if (typeof value !== 'string' || value.length > max || /\0|[\uD800-\uDFFF]/u.test(value)) {
    throw new ValidationError('Invalid text')
  }
  const trimmed = value.trim()
  if (required && !trimmed) throw new ValidationError('Required text missing')
  return trimmed
}

export function sanitizeSummary(value: unknown, max = 240): string {
  const s = String(value ?? '')
    .replace(/\0/g, '')
    .replace(/pfa_[\w-]{43}/g, '[redacted]')
    .replace(/pb_[\w-]{20,}/g, '[redacted]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .trim()
  return s.slice(0, max)
}

export function cursorRebuildError(reason: string, earliestSeq: number, latestSeq: number): ConflictError {
  return new ConflictError('Cursor rebuild required', {
    code: 'CURSOR_REBUILD_REQUIRED',
    includeCode: true,
    details: { reason, earliestSeq, latestSeq },
  })
}

export interface EventListFilter {
  agentId?: number
  source?: string
  type?: string
  severity?: EventSeverity
  handlingStatus?: HandlingStatus
  from?: string
  to?: string
  limit: number
  cursor?: number
}

function parseIsoFilter(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new ValidationError('Invalid timestamp filter')
  const d = Date.parse(value)
  if (!Number.isFinite(d)) throw new ValidationError('Invalid timestamp filter')
  return new Date(d).toISOString()
}

export function parseEventFilter(input: Row, agentId?: number): EventListFilter {
  const allowed = ['source', 'type', 'severity', 'handlingStatus', 'from', 'to', 'limit', 'cursor']
  if (Object.keys(input).some(k => !allowed.includes(k))) throw new ValidationError('Invalid filter')
  const limit = positive(input.limit ?? 20)
  if (limit > 50) throw new ValidationError('Limit exceeds 50')
  const out: EventListFilter = { agentId, limit }
  if (input.source !== undefined && input.source !== '') {
    const src = String(input.source)
    if (!(ALL_SOURCE_NAMES as readonly string[]).includes(src)) throw new ValidationError('Invalid source')
    out.source = src
  }
  if (input.type !== undefined && input.type !== '') {
    const t = cleanText(input.type, 100, true)
    out.type = t
  }
  if (input.severity !== undefined && input.severity !== '') {
    const sev = String(input.severity)
    if (!(EVENT_SEVERITIES as readonly string[]).includes(sev)) throw new ValidationError('Invalid severity')
    out.severity = sev as EventSeverity
  }
  if (input.handlingStatus !== undefined && input.handlingStatus !== '') {
    const st = String(input.handlingStatus)
    if (!(HANDLING_STATUSES as readonly string[]).includes(st)) throw new ValidationError('Invalid handlingStatus')
    out.handlingStatus = st as HandlingStatus
  }
  if (input.from !== undefined && input.from !== '') out.from = parseIsoFilter(input.from)
  if (input.to !== undefined && input.to !== '') out.to = parseIsoFilter(input.to)
  if (input.cursor !== undefined && input.cursor !== '') out.cursor = positive(input.cursor)
  return out
}

export function parseHandlingInput(input: Row): { version: number; status: HandlingStatus; reason: string } {
  const allowed = ['version', 'status', 'reason']
  if (Object.keys(input).some(k => !allowed.includes(k))) throw new ValidationError('Invalid handling input')
  const version = positive(input.version)
  const status = String(input.status ?? '')
  if (!(HANDLING_STATUSES as readonly string[]).includes(status)) throw new ValidationError('Invalid handling status')
  const reason = input.reason === undefined ? '' : cleanText(input.reason, 1000)
  if (/pfa_[\w-]{43}/.test(reason)) throw new ValidationError('Invalid reason')
  return { version, status: status as HandlingStatus, reason }
}

export function assertHandlingTransition(
  currentStatus: HandlingStatus,
  nextStatus: HandlingStatus,
  reason: string,
): void {
  if (HANDLING_RANK[nextStatus] < HANDLING_RANK[currentStatus] && !reason.trim()) {
    throw new ValidationError('Reason is required when reverting handling status')
  }
}

function parseStringArray(raw: unknown, allowed?: readonly string[], max = 20): string[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw) || raw.length > max) throw new ValidationError('Invalid subscription filter')
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim() || item.length > 100 || /\0/.test(item)) {
      throw new ValidationError('Invalid subscription filter item')
    }
    const v = item.trim()
    if (allowed && !allowed.includes(v)) throw new ValidationError('Unsupported filter value')
    if (!out.includes(v)) out.push(v)
  }
  return out
}

export interface SubscriptionCreateInput {
  name: string
  sources: string[]
  types: string[]
  severities: string[]
  startMode: StartMode
  fromSeq?: number
}

export function parseSubscriptionCreate(input: Row): SubscriptionCreateInput {
  const allowed = ['name', 'sources', 'types', 'severities', 'startMode', 'fromSeq']
  if (Object.keys(input).some(k => !allowed.includes(k))) throw new ValidationError('Invalid subscription input')
  const name = cleanText(input.name ?? 'default', 80, true)
  const sources = parseStringArray(input.sources, ALL_SOURCE_NAMES)
  const types = parseStringArray(input.types)
  const severities = parseStringArray(input.severities, EVENT_SEVERITIES)
  const startMode = String(input.startMode ?? 'now')
  if (!(START_MODES as readonly string[]).includes(startMode)) throw new ValidationError('Invalid startMode')
  let fromSeq: number | undefined
  if (startMode === 'from_seq') {
    fromSeq = nonNegative(input.fromSeq, 'fromSeq must be a non-negative integer')
  } else if (input.fromSeq !== undefined) {
    throw new ValidationError('fromSeq is only allowed when startMode is from_seq')
  }
  return { name, sources, types, severities, startMode: startMode as StartMode, fromSeq }
}

export interface SubscriptionUpdateInput {
  name?: string
  sources?: string[]
  types?: string[]
  severities?: string[]
  active?: boolean
}

export function parseSubscriptionUpdate(input: Row): SubscriptionUpdateInput {
  const allowed = ['name', 'sources', 'types', 'severities', 'active']
  if (!Object.keys(input).length || Object.keys(input).some(k => !allowed.includes(k))) {
    throw new ValidationError('Invalid subscription update')
  }
  const out: SubscriptionUpdateInput = {}
  if ('name' in input) out.name = cleanText(input.name, 80, true)
  if ('sources' in input) out.sources = parseStringArray(input.sources, ALL_SOURCE_NAMES)
  if ('types' in input) out.types = parseStringArray(input.types)
  if ('severities' in input) out.severities = parseStringArray(input.severities, EVENT_SEVERITIES)
  if ('active' in input) {
    if (typeof input.active !== 'boolean') throw new ValidationError('active must be boolean')
    out.active = input.active
  }
  return out
}

export function parseResetInput(input: Row): { startMode: StartMode; fromSeq?: number } {
  const allowed = ['startMode', 'fromSeq']
  if (Object.keys(input).some(k => !allowed.includes(k))) throw new ValidationError('Invalid reset input')
  const startMode = String(input.startMode ?? 'now')
  if (!(START_MODES as readonly string[]).includes(startMode)) throw new ValidationError('Invalid startMode')
  if (startMode === 'from_seq') {
    return { startMode, fromSeq: nonNegative(input.fromSeq, 'fromSeq must be a non-negative integer') }
  }
  if (input.fromSeq !== undefined) throw new ValidationError('fromSeq is only allowed when startMode is from_seq')
  return { startMode: startMode as StartMode }
}

export function parseConvertTaskInput(input: Row, isAgent: boolean): {
  title?: string
  description?: string
  priority: 'low' | 'normal' | 'high'
  dueDate?: string | null
  dueAt?: string | null
  assigneeKind: 'owner' | 'agent'
  assigneeId: string
  projectId?: number | null
} {
  const allowed = ['title', 'description', 'priority', 'dueDate', 'dueAt', 'projectId', ...(isAgent ? [] : ['assigneeKind', 'assigneeId'])]
  if (Object.keys(input).some(k => !allowed.includes(k))) throw new ValidationError('Invalid task conversion input')
  const priority = String(input.priority ?? 'normal')
  if (!['low', 'normal', 'high'].includes(priority)) throw new ValidationError('Invalid priority')
  if (input.dueDate != null && input.dueAt != null) throw new ValidationError('Cannot set both dueDate and dueAt')
  let dueDate: string | null | undefined
  let dueAt: string | null | undefined
  if ('dueDate' in input) {
    if (input.dueDate === null || input.dueDate === '') dueDate = null
    else {
      const s = cleanText(input.dueDate, 10, true)
      if (!/^\d{4}-\d\d-\d\d$/.test(s) || !Number.isFinite(Date.parse(s))) throw new ValidationError('Invalid dueDate')
      dueDate = s
    }
  }
  if ('dueAt' in input) {
    if (input.dueAt === null || input.dueAt === '') dueAt = null
    else {
      const s = cleanText(input.dueAt, 40, true)
      if (!Number.isFinite(Date.parse(s))) throw new ValidationError('Invalid dueAt')
      dueAt = new Date(s).toISOString()
    }
  }
  let projectId: number | null | undefined
  if ('projectId' in input) {
    projectId = input.projectId == null ? null : positive(input.projectId)
  }
  const title = 'title' in input && input.title !== undefined ? cleanText(input.title, 200, true) : undefined
  const description = 'description' in input && input.description !== undefined ? cleanText(input.description, 20000) : undefined
  if (isAgent) {
    return { title, description, priority: priority as 'low' | 'normal' | 'high', dueDate, dueAt, assigneeKind: 'agent', assigneeId: '', projectId }
  }
  const assigneeKind = String(input.assigneeKind ?? (input.assigneeId && input.assigneeId !== 'owner' ? 'agent' : 'owner'))
  if (!['owner', 'agent'].includes(assigneeKind)) throw new ValidationError('Invalid assigneeKind')
  const assigneeId = assigneeKind === 'owner' ? 'owner' : String(positive(input.assigneeId))
  return { title, description, priority: priority as 'low' | 'normal' | 'high', dueDate, dueAt, assigneeKind: assigneeKind as 'owner' | 'agent', assigneeId, projectId }
}

export function deriveDedupKey(eventId: number, agentId?: number, projectId?: number | null): string {
  if (!agentId) return `event:${eventId}:create_task:owner`
  return `event:${eventId}:create_task:agent:${agentId}:p${projectId ?? 'none'}`
}

export interface PublishEventInput {
  type: string
  source: string
  sourceKey: string
  resourceKind: string
  resourceId: string
  occurredAt: string
  recordedAt?: string
  severity: EventSeverity
  summary: string
  payload: Row
}

export interface EventStore {
  list(filter: EventListFilter): Promise<Row[]>
  get(id: number, agentId?: number): Promise<Row>
  handle(id: number, input: { version: number; status: HandlingStatus; reason: string }, actor: string): Promise<Row>
  convertToTask(
    eventId: number,
    input: ReturnType<typeof parseConvertTaskInput>,
    actor: { agentId?: number; requestId: string; keyHash?: string; inputHash?: string },
  ): Promise<{ task: { id: number } & Row; link: Row; deduplicated: boolean; replayed: boolean }>
  createSubscription(agentId: number, input: SubscriptionCreateInput): Promise<Row>
  listSubscriptions(agentId: number): Promise<Row>
  updateSubscription(agentId: number, id: number, input: SubscriptionUpdateInput): Promise<Row>
  deleteSubscription(agentId: number, id: number): Promise<boolean>
  resetSubscription(agentId: number, id: number, input: { startMode: StartMode; fromSeq?: number }): Promise<Row>
  pullSubscription(agentId: number, id: number, opts: { limit: number; afterSeq?: number }): Promise<Row>
  ackSubscription(agentId: number, id: number, seq: number): Promise<Row>
  publish(input: PublishEventInput): Promise<{ id: number; publishSeq: number; created: boolean }>
  scanOverdueTasks(nowIso?: string): Promise<{ scanned: number; created: number }>
  listSourceEventsForTask(taskId: number, agentId?: number): Promise<Row[]>
}
