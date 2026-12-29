export const triggers = [
  'monitor.incident.opened', 'monitor.incident.closed', 'task.overdue', 'backup.failed',
  'asset.expiring', 'asset.expired', 'host.metric.alert.opened', 'host.metric.alert.closed',
] as const

export const priorities = ['low', 'normal', 'high'] as const
export const severities = ['info', 'warning', 'critical'] as const
export const handling = ['new', 'acknowledged', 'resolved'] as const
export const incidents = ['down', 'missing', 'recovered', 'reported'] as const
export const statuses = ['skipped', 'pending', 'running', 'retrying', 'failed', 'succeeded', 'cancelled'] as const
export type Priority = typeof priorities[number]
export type ActionSpec =
  | { id: 'task'; title: string; priority: Priority }
  | { id: 'suggest'; status: 'acknowledged' | 'resolved' }
  | { id: 'notify'; channelId: number }
export type Spec = {
  name: string
  triggerSpec: { type: typeof triggers[number] }
  conditionSpec: {
    resourceId?: string
    tag?: string
    status?: typeof handling[number]
    severity?: typeof severities[number]
    priority?: Priority
    incident?: typeof incidents[number]
    from?: string
    to?: string
  }
  actionSpecs: ActionSpec[]
}
export type Rule = Spec & {
  id: number; version: number; enabled: boolean; createdBy: string; startSeq: number; updatedAt: string
}
export type Fact = {
  id: number; type: string; resourceId: string; occurredAt: string; severity: string; status: string
  summary: string; tags: string[]; priority?: string; incident?: string; incidentId?: number
  automated?: boolean; missing?: boolean
}
export type Preview = {
  event: Fact; matched: boolean; reasons: string[]
  actions: (ActionSpec & { operationKey: string })[]
}
export type RunStatus = typeof statuses[number]
export type ActionStatus = Exclude<RunStatus, 'skipped'>
export type ActionHistoryEntry = { at: string; reason: string }
export type ActionRun = {
  actionId: 'task' | 'suggest' | 'notify'
  operationKey: string
  status: ActionStatus
  attempt: number
  receiptRef: string | null
  retryAt: string | null
  leaseUntil: string | null
  error: string | null
  history: ActionHistoryEntry[]
}
export type RecentRun = {
  id: number
  eventId: number
  ruleVersion: number
  matched: boolean
  status: RunStatus
  startedAt: string
  finishedAt: string | null
  error: string | null
}
export type RuleListItem = Rule & {
  lastRun: string | null
  lastError: string | null
  recentRuns: RecentRun[]
}
export type Run = {
  id: number; ruleId: number; eventId: number; ruleVersion: number; matched: boolean
  status: RunStatus; attempt: number; error: string | null
  startedAt: string; finishedAt: string | null
  snapshot: { rule: Rule; preview: Preview; replay: boolean }
  actions: ActionRun[]
}
export type RunPage = { items: Run[]; nextCursor: string | null }
export type AutomationOptions = {
  timeZone: string
  workerEnabled: boolean
  monitors: { id: number; name: string; group: string | null }[]
  assets: { id: number; name: string; tags: string[] }[]
  channels: { id: number; kind: 'webhook' | 'email'; enabled: boolean; events: string[] }[]
  events: { id: number; type: string; summary: string; resourceId: string; occurredAt: string }[]
}
export type ReplayPreview = {
  previews: Preview[]
  alreadyPlanned: number[]
}
export type ReplayResult = {
  planned: number
  skipped: number
  existing: number
  runs: Run[]
}
export type TickResult = {
  planned: number
  skipped: number
  executed: number
  succeeded: number
  retrying: number
  failed: number
  budgetExhausted: boolean
}
