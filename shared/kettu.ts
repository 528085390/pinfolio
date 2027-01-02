// 仅用于工作请求元数据。插件单文件沙箱无法导入本模块，字段在双库契约中对照。
export const workStates = ['accepted', 'received', 'queued', 'running', 'waiting_user', 'approval_timeout',
  'delivered', 'completed', 'failed', 'cancelled', 'expired'] as const
export type WorkState = typeof workStates[number]
export const deliveryStages = ['validating', 'note_create', 'submit'] as const
export type DeliveryStage = typeof deliveryStages[number]
export const DELIVERED_GRACE_MS = 30_000
export type WorkObservation = {
  status: WorkState
  sessionId: string | null
  botId: string
  botName: string
  handle: string
  host: 'local'
  hostLabel: string
  project: string
  deliveryStage?: DeliveryStage | null
  deliveryError?: string | null
}
export type WorkTrace = WorkObservation & {
  firstSeen: Partial<Record<WorkState, string>>
  deliveryFailedAt?: string | null
}

const unsafe = /pf[al]_[\w-]+|pb_(?:push_|\w{20})|enc:v\d+:|(?:Bearer|Basic)\s+\S+|lease[_-]?proof|(?:password|passwd|secret|token|api[_ -]?key|authorization|凭据|密钥|口令|密码)["']?\s*[:=：]|(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]{8,}|-----BEGIN .*PRIVATE KEY|:\/\/[^/\s]+@/i
export function workId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,127}$/.test(id) && !unsafe.test(id)
}
export function workLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && !unsafe.test(value) &&
    !/[\\/]|[\u0000-\u001f\u202a-\u202e\u2066-\u2069\uD800-\uDFFF]/u.test(value)
}
export function workErrorCode(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9_]{1,47}$/.test(value) && !unsafe.test(value)
}

export type DerivedWorkStage =
  | 'claimed'
  | 'running'
  | 'waiting_user'
  | 'delivering'
  | 'delivered_unconfirmed'
  | 'delivery_blocked'
  | 'submitted'
  | 'failed'
  | 'cancelled'
  | 'unknown'

export function deriveAttemptStage(attempt: {
  state: string
  lastHeartbeat?: string | null
  leaseUntil?: string | null
  kettu?: WorkTrace | null
} | null | undefined, nowMs = Date.now()): DerivedWorkStage {
  if (!attempt) return 'claimed'
  if (attempt.state === 'submitted') return 'submitted'
  if (attempt.state === 'failed') return 'failed'
  if (attempt.state === 'cancelled') return 'cancelled'
  const trace = attempt.kettu
  if (trace?.deliveryStage && trace?.deliveryError) return 'delivery_blocked'
  if (attempt.state === 'expired') return 'unknown'
  const active = attempt.state === 'leased' || attempt.state === 'running'
  if (active && attempt.leaseUntil && Date.parse(attempt.leaseUntil) <= nowMs) return 'unknown'
  if (!trace) return attempt.state === 'leased' ? 'claimed' : 'running'
  if (trace.status === 'waiting_user') return 'waiting_user'
  if (trace.status === 'failed') return 'failed'
  if (trace.status === 'cancelled') return 'cancelled'
  if (trace.status === 'expired' || trace.status === 'approval_timeout') return 'unknown'
  if (trace.status === 'delivered' || trace.status === 'completed') {
    const refMs = Date.parse(trace.firstSeen.delivered ?? trace.firstSeen.completed ?? attempt.lastHeartbeat ?? '')
    if (Number.isFinite(refMs) && nowMs - refMs >= DELIVERED_GRACE_MS) return 'delivered_unconfirmed'
    return 'delivering'
  }
  return 'running'
}

export const taskExecutionStates = ['running', 'recovery', 'queued', 'manual'] as const
export type TaskExecutionState = typeof taskExecutionStates[number]
export type TaskExecutionCounts = Record<TaskExecutionState | 'awaiting_review', number>
export type TaskExecutionBucket = TaskExecutionState | 'awaiting_review' | 'todo' | 'closed'
export type TaskExecutionStage = DerivedWorkStage | 'queued' | 'manual' | 'awaiting_review' | null

export type TaskExecutionHint = {
  leaseUntil: string | null
  attemptState: string | null
  failureCode: string | null
  deliveryStage: DeliveryStage | null
  deliveryError: string | null
  lastWorkStatus: WorkState | null
}

export type TaskExecutionInfo = {
  executionState: TaskExecutionBucket
  executionStage: TaskExecutionStage
}

/**
 * Classifies a task's real execution bucket separately from its business status (todo/doing/in_review).
 * Never mutates state: expired leases, missing active attempts for leased/running queue states,
 * delivery blocks, and unconfirmed deliveries are always grouped under `recovery`.
 */
export function classifyTaskExecution(
  task: { status: string; queueState?: string | null },
  activeAttempt?: {
    state: string
    lastHeartbeat?: string | null
    leaseUntil?: string | null
    kettu?: WorkTrace | null
  } | null,
  nowMs = Date.now(),
): TaskExecutionInfo {
  if (task.status === 'in_review') {
    return { executionState: 'awaiting_review', executionStage: 'awaiting_review' }
  }
  if (task.status === 'done' || task.status === 'cancelled') {
    return { executionState: 'closed', executionStage: null }
  }
  if (activeAttempt) {
    const stage = deriveAttemptStage(activeAttempt, nowMs)
    if (stage === 'claimed' || stage === 'running' || stage === 'waiting_user' || stage === 'delivering') {
      return { executionState: 'running', executionStage: stage }
    }
    return { executionState: 'recovery', executionStage: stage }
  }
  const qState = task.queueState ?? 'idle'
  if (qState === 'unknown' || qState === 'failed' || qState === 'leased' || qState === 'running') {
    return { executionState: 'recovery', executionStage: qState === 'failed' ? 'failed' : 'unknown' }
  }
  if (qState === 'queued') {
    return { executionState: 'queued', executionStage: 'queued' }
  }
  if (task.status === 'doing') {
    return { executionState: 'manual', executionStage: 'manual' }
  }
  return { executionState: 'todo', executionStage: null }
}
