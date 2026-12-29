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
export type Run = {
  id: number; ruleId: number; eventId: number; ruleVersion: number; matched: boolean
  status: typeof statuses[number]; attempt: number; error: string | null
  startedAt: string; finishedAt: string | null
  snapshot: { rule: Rule; preview: Preview; replay: boolean }
  actions: {
    actionId: string; operationKey: string; status: string; attempt: number; receiptRef: string | null
    retryAt: string | null; leaseUntil: string | null; error: string | null; history: { at: string; reason: string }[]
  }[]
}
