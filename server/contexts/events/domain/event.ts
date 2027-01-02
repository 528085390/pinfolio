import { ConflictError, ValidationError } from '../../../shared/domain/errors.js'

export type Row = Record<string, unknown>

export const EVENT_SOURCES = [
  { source: 'monitor', label: 'Monitor incidents', supported: true },
  { source: 'task', label: 'Task events', supported: true },
  { source: 'backup', label: 'Backup failures', supported: true },
  { source: 'asset', label: 'Asset expiry', supported: true },
  { source: 'host', label: 'Host metrics (explicit rules only)', supported: true },
] as const

export const SUPPORTED_SOURCES = ['monitor', 'task', 'backup', 'asset', 'host'] as const
export const ALL_SOURCE_NAMES = ['monitor', 'task', 'backup', 'asset', 'host'] as const
export const EVENT_TYPES = [
  'monitor.incident.opened',
  'monitor.incident.closed',
  'task.overdue',
  'task.queue.claimed',
  'task.queue.expired',
  'task.queue.submitted',
  'task.queue.failed',
  'backup.failed',
  'asset.expiring',
  'asset.expired',
  'host.metric.alert.opened',
  'host.metric.alert.closed',
] as const
export const HOST_ALERT_METRICS = ['cpu_pct', 'mem_pct', 'disk_pct'] as const
export const HOST_ALERT_OPERATORS = ['gte', 'gt'] as const
export const HOST_ALERT_SEVERITIES = ['warning', 'critical'] as const
export type HostAlertMetric = typeof HOST_ALERT_METRICS[number]
export type HostAlertOperator = typeof HOST_ALERT_OPERATORS[number]
export type HostAlertSeverity = typeof HOST_ALERT_SEVERITIES[number]
export const BACKUP_TRIGGERS = ['scheduled', 'manual', 'cli'] as const
export type BackupTrigger = typeof BACKUP_TRIGGERS[number]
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
    .replace(/enc:v1:[^\s]+/g, '[redacted]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/(?:token|secret|password|apikey|api_key)\s*[:=]\s*\S+/gi, '[redacted]')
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
  recovery?: 'pending' | 'recovered_unconfirmed'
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
  const allowed = ['source', 'type', 'severity', 'handlingStatus', 'recovery', 'from', 'to', 'limit', 'cursor']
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
  if (input.recovery !== undefined && input.recovery !== '') {
    if (input.recovery !== 'pending' && input.recovery !== 'recovered_unconfirmed') throw new ValidationError('Invalid recovery')
    out.recovery = input.recovery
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
  const { startMode = 'now', fromSeq } = input
  return { name, sources, types, severities, ...parseStartPosition(startMode, fromSeq) }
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
  if (input.startMode === undefined) throw new ValidationError('Explicit startMode required: reset may skip or duplicate events')
  return parseStartPosition(input.startMode, input.fromSeq)
}

function parseStartPosition(startMode: unknown, fromSeq: unknown): { startMode: StartMode; fromSeq?: number } {
  if (startMode === 'from_seq') {
    return { startMode, fromSeq: nonNegative(fromSeq, 'fromSeq must be a non-negative integer') }
  }
  if (startMode !== 'now' && startMode !== 'earliest') throw new ValidationError('Invalid startMode')
  if (fromSeq !== undefined) throw new ValidationError('fromSeq is only allowed when startMode is from_seq')
  return { startMode }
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

export interface HostAlertRuleCreateInput {
  hostId: string
  metric: HostAlertMetric
  operator: HostAlertOperator
  threshold: number
  recoverThreshold: number
  consecutiveSamples: number
  severity: HostAlertSeverity
  enabled: boolean
}

export interface HostAlertRuleUpdateInput {
  hostId?: string
  metric?: HostAlertMetric
  operator?: HostAlertOperator
  threshold?: number
  recoverThreshold?: number
  consecutiveSamples?: number
  severity?: HostAlertSeverity
  enabled?: boolean
}

function pctNumber(value: unknown, label: string): number {
  const n = Number(value)
  if (typeof value !== 'number' || !Number.isFinite(n) || n < 0 || n > 100) {
    throw new ValidationError(label)
  }
  return n
}

export function parseHostAlertRuleCreate(input: Row): HostAlertRuleCreateInput {
  const allowed = ['hostId', 'metric', 'operator', 'threshold', 'recoverThreshold', 'consecutiveSamples', 'severity', 'enabled']
  if (Object.keys(input).some(k => !allowed.includes(k))) throw new ValidationError('Invalid host alert rule input')
  const hostId = cleanText(input.hostId, 120, true)
  const metric = String(input.metric ?? '')
  if (!(HOST_ALERT_METRICS as readonly string[]).includes(metric)) throw new ValidationError('Invalid metric')
  const operator = String(input.operator ?? 'gte')
  if (!(HOST_ALERT_OPERATORS as readonly string[]).includes(operator)) throw new ValidationError('Invalid operator')
  const threshold = pctNumber(input.threshold, 'threshold must be between 0 and 100')
  const recoverThreshold = pctNumber(input.recoverThreshold, 'recoverThreshold must be between 0 and 100')
  if (recoverThreshold > threshold) throw new ValidationError('recoverThreshold must be <= threshold')
  const consecutiveSamples = input.consecutiveSamples === undefined ? 1 : positive(input.consecutiveSamples, 'consecutiveSamples must be a positive integer')
  if (consecutiveSamples > 100) throw new ValidationError('consecutiveSamples exceeds 100')
  const severity = String(input.severity ?? 'warning')
  if (!(HOST_ALERT_SEVERITIES as readonly string[]).includes(severity)) throw new ValidationError('Invalid severity')
  const enabled = input.enabled === undefined ? true : Boolean(input.enabled)
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw new ValidationError('enabled must be boolean')
  return {
    hostId,
    metric: metric as HostAlertMetric,
    operator: operator as HostAlertOperator,
    threshold,
    recoverThreshold,
    consecutiveSamples,
    severity: severity as HostAlertSeverity,
    enabled,
  }
}

export function parseHostAlertRuleUpdate(input: Row): HostAlertRuleUpdateInput {
  const allowed = ['hostId', 'metric', 'operator', 'threshold', 'recoverThreshold', 'consecutiveSamples', 'severity', 'enabled']
  if (!Object.keys(input).length || Object.keys(input).some(k => !allowed.includes(k))) {
    throw new ValidationError('Invalid host alert rule update')
  }
  const out: HostAlertRuleUpdateInput = {}
  if ('hostId' in input) out.hostId = cleanText(input.hostId, 120, true)
  if ('metric' in input) {
    const metric = String(input.metric)
    if (!(HOST_ALERT_METRICS as readonly string[]).includes(metric)) throw new ValidationError('Invalid metric')
    out.metric = metric as HostAlertMetric
  }
  if ('operator' in input) {
    const operator = String(input.operator)
    if (!(HOST_ALERT_OPERATORS as readonly string[]).includes(operator)) throw new ValidationError('Invalid operator')
    out.operator = operator as HostAlertOperator
  }
  if ('threshold' in input) out.threshold = pctNumber(input.threshold, 'threshold must be between 0 and 100')
  if ('recoverThreshold' in input) out.recoverThreshold = pctNumber(input.recoverThreshold, 'recoverThreshold must be between 0 and 100')
  if ('consecutiveSamples' in input) {
    const c = positive(input.consecutiveSamples, 'consecutiveSamples must be a positive integer')
    if (c > 100) throw new ValidationError('consecutiveSamples exceeds 100')
    out.consecutiveSamples = c
  }
  if ('severity' in input) {
    const sev = String(input.severity)
    if (!(HOST_ALERT_SEVERITIES as readonly string[]).includes(sev)) throw new ValidationError('Invalid severity')
    out.severity = sev as HostAlertSeverity
  }
  if ('enabled' in input) {
    if (typeof input.enabled !== 'boolean') throw new ValidationError('enabled must be boolean')
    out.enabled = input.enabled
  }
  return out
}

export interface HostMetricSampleInput {
  cpu_pct?: number | null
  mem_pct?: number | null
  disk_pct?: number | null
}

export interface BackupRunInput {
  runKey: string
  trigger: BackupTrigger
  status: 'running' | 'succeeded' | 'failed'
  startedAt?: string
  finishedAt?: string | null
  errorSummary?: string
  archiveName?: string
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
  scanAssetExpiry(nowIso?: string): Promise<{ scanned: number; created: number }>
  recordBackupRun(input: BackupRunInput): Promise<{ id: number; runKey: string; status: string; eventCreated: boolean }>
  reconcileBackupFailures(): Promise<{ scanned: number; created: number }>
  listHostAlertRules(): Promise<Row[]>
  createHostAlertRule(input: HostAlertRuleCreateInput): Promise<Row>
  updateHostAlertRule(id: number, input: HostAlertRuleUpdateInput): Promise<Row>
  deleteHostAlertRule(id: number): Promise<boolean>
  evaluateHostSample(hostId: string, sample: HostMetricSampleInput, observedAt?: string): Promise<{ evaluated: number; opened: number; closed: number }>
  listSourceEventsForTask(taskId: number, agentId?: number): Promise<Row[]>
}
