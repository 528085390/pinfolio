import { observation, workPrefix } from './work-trace.js'
import { ConflictError, ValidationError } from '../../../shared/domain/errors.js'

export type Row = Record<string, unknown>

export const QUEUE_POLICIES = ['manual_only', 'safe_readonly', 'idempotent'] as const
export type QueuePolicy = typeof QUEUE_POLICIES[number]

export const QUEUE_STATES = ['idle', 'queued', 'leased', 'running', 'unknown', 'failed', 'submitted'] as const
export type QueueState = typeof QUEUE_STATES[number]

export const ATTEMPT_STATES = ['leased', 'running', 'expired', 'failed', 'submitted', 'cancelled'] as const
export type AttemptState = typeof ATTEMPT_STATES[number]

export const RETRY_CLASSES = ['none', 'safe_readonly', 'idempotent', 'transient_unknown'] as const
export type RetryClass = typeof RETRY_CLASSES[number]

export type QueueAction = 'claim' | 'heartbeat' | 'fail' | 'submit' | 'release' | 'retry' | 'cancel'

export type QueueEvent = {
  type: 'task.queue.claimed' | 'task.queue.expired' | 'task.queue.submitted' | 'task.queue.failed'
  taskId: number
  attemptId: number
  fencingEpoch: number
  agentId: number
  severity: 'info' | 'warning'
  summary: string
  occurredAt: string
  payload: Record<string, string | number | boolean | null>
}

export type KeyMaterial = {
  keyHash: string
  inputHash: string
}

export type Actor = {
  requestId: string
  agentId?: number
}

const SECRET_PATTERNS = [
  /pfa_[\w-]{43}/g,
  /pfl_[\w-]{43}/g,
  /pb_(?:push_[A-Za-z0-9_-]+|[A-Za-z0-9_-]{43})/g,
  /enc:v\d+:[A-Za-z0-9+/=:-]+/g,
  /Bearer\s+\S+/gi,
]

const invalid = (msg = 'Invalid queue input'): never => { throw new ValidationError(msg) }
export const queueConflict = (msg: string, code = 'conflict', details?: Record<string, unknown>): never => {
  throw new ConflictError(msg, { code, details })
}

export function positive(value: unknown, label = 'Expected positive integer'): number {
  const n = Number(value)
  if (!Number.isSafeInteger(n) || n < 1 || (n !== value && String(n) !== String(value))) {
    throw new ValidationError(label)
  }
  return n
}

export function cleanText(value: unknown, max: number, required = false): string {
  if (typeof value !== 'string' || value.length > max || /\0|[\uD800-\uDFFF]/u.test(value)) {
    invalid('Invalid text field')
  }
  const trimmed = (value as string).trim()
  if (required && !trimmed) invalid('Required field missing')
  return trimmed
}

export function assertNoRawSecret(value: string, label: string): string {
  for (const re of SECRET_PATTERNS) {
    re.lastIndex = 0
    if (re.test(value)) invalid(`${label} must not contain tokens or credentials`)
  }
  return value
}

export function redactQueueText(value: unknown, max = 2000): string {
  let s = String(value ?? '').replace(/\0/g, '')
  s = s
    .replace(/pfa_[\w-]{43}/g, '[redacted]')
    .replace(/pfl_[\w-]{43}/g, '[redacted]')
    .replace(/pb_(?:push_[A-Za-z0-9_-]+|[A-Za-z0-9_-]{43})/g, '[redacted]')
    .replace(/enc:v\d+:[A-Za-z0-9+/=:-]+/g, '[redacted]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/((?:password|passwd|secret|token|leaseProof|lease_proof|api[_-]?key|authorization)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s"',;}&]+)/gi, '$1[redacted]')
  return s.trim().slice(0, max)
}

function allowKeys(input: Row, allowed: string[]) {
  if (Object.keys(input).some(k => !allowed.includes(k))) invalid('Unexpected field')
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) invalid(`Invalid ${label}`)
  return value as T
}

export type QueueCursor = {
  rank: number
  deadline: number
  id: number
}

function parseQueueCursor(value: unknown): QueueCursor {
  const parts = /^([012])_(-?\d{1,16})_(\d+)$/.exec(cleanText(value, 48, true))
  if (!parts || !Number.isSafeInteger(Number(parts[2]))) invalid('Invalid cursor')
  return { rank: Number(parts![1]), deadline: Number(parts![2]), id: positive(parts![3], 'Invalid cursor') }
}

export function parseAvailableFilters(input: Row) {
  allowKeys(input, ['limit', 'cursor'])
  const limit = positive(input.limit ?? 20, 'Invalid limit')
  if (limit > 50) invalid('Limit exceeds maximum 50')
  const cursor = input.cursor === undefined ? undefined : parseQueueCursor(input.cursor)
  return { limit, cursor }
}

export function parseClaimCommand(input: Row) {
  allowKeys(input, ['taskId', 'workerId', 'version', 'operationId'])
  const workerId = assertNoRawSecret(cleanText(input.workerId, 128, true), 'workerId')
  const taskId = input.taskId === undefined ? undefined : positive(input.taskId, 'Invalid taskId')
  const version = input.version === undefined ? undefined : positive(input.version, 'Invalid version')
  if (version !== undefined && taskId === undefined) invalid('version requires taskId')
  const operationId = input.operationId === undefined
    ? undefined
    : assertNoRawSecret(cleanText(input.operationId, 128, true), 'operationId')
  return { taskId, workerId, version, operationId }
}

export type ClaimCommand = ReturnType<typeof parseClaimCommand> & {
  agentId: number
  requestId: string
  key: KeyMaterial
  leaseProof: string
  leaseIdHash: string
}

export function parseHeartbeatCommand(input: Row) {
  allowKeys(input, ['fencingEpoch', 'leaseProof', 'version', 'taskVersion', 'progress', 'checkpointRef', 'externalRunId', 'kettu'])
  const fencingEpoch = positive(input.fencingEpoch, 'Invalid fencingEpoch')
  const version = positive(input.version, 'Invalid version')
  const leaseProof = cleanText(input.leaseProof, 128, true)
  if (!/^pfl_[\w-]{43}$/.test(leaseProof)) invalid('Invalid leaseProof')
  const taskVersion = input.taskVersion === undefined ? undefined : positive(input.taskVersion, 'Invalid taskVersion')
  const progress = input.progress === undefined ? undefined : redactQueueText(cleanText(input.progress, 2000), 2000)
  const checkpointRef = input.checkpointRef === undefined
    ? undefined
    : (input.checkpointRef === null ? null : assertNoRawSecret(cleanText(input.checkpointRef, 256, true), 'checkpointRef'))
  const externalRunId = input.externalRunId === undefined
    ? undefined
    : (input.externalRunId === null ? null : assertNoRawSecret(cleanText(input.externalRunId, 128, true), 'externalRunId'))
  const kettu = input.kettu === undefined ? undefined : observation(input.kettu)
  if (progress?.startsWith(workPrefix) || (kettu && (!externalRunId || progress !== 'Kettu ' + kettu.status))) {
    invalid('Invalid Kettu progress')
  }
  return { fencingEpoch, leaseProof, version, taskVersion, progress, checkpointRef, externalRunId, kettu }
}

export type HeartbeatCommand = Omit<ReturnType<typeof parseHeartbeatCommand>, 'kettu'> & {
  kettu?: ReturnType<typeof observation>
  attemptId: number
  agentId: number
  requestId: string
  key: KeyMaterial
  leaseIdHash: string
}

export function parseFailCommand(input: Row) {
  allowKeys(input, ['fencingEpoch', 'leaseProof', 'version', 'taskVersion', 'failureCode', 'reason', 'retryClass'])
  const fencingEpoch = positive(input.fencingEpoch, 'Invalid fencingEpoch')
  const version = positive(input.version, 'Invalid version')
  const leaseProof = cleanText(input.leaseProof, 128, true)
  if (!/^pfl_[\w-]{43}$/.test(leaseProof)) invalid('Invalid leaseProof')
  const taskVersion = input.taskVersion === undefined ? undefined : positive(input.taskVersion, 'Invalid taskVersion')
  const failureCode = input.failureCode === undefined
    ? 'worker_reported_failure'
    : assertNoRawSecret(cleanText(input.failureCode, 120, true), 'failureCode')
  const reason = input.reason === undefined ? '' : redactQueueText(cleanText(input.reason, 500), 500)
  const retryClass: RetryClass = input.retryClass === undefined
    ? 'none'
    : oneOf(input.retryClass, RETRY_CLASSES, 'retryClass')
  return { fencingEpoch, leaseProof, version, taskVersion, failureCode, reason, retryClass }
}

export type FailCommand = ReturnType<typeof parseFailCommand> & {
  attemptId: number
  agentId: number
  requestId: string
  key: KeyMaterial
  leaseIdHash: string
}

export function parseSubmitCommand(input: Row) {
  allowKeys(input, ['fencingEpoch', 'leaseProof', 'version', 'taskVersion', 'summary', 'resultNoteId'])
  const fencingEpoch = positive(input.fencingEpoch, 'Invalid fencingEpoch')
  const version = positive(input.version, 'Invalid version')
  const taskVersion = positive(input.taskVersion, 'Invalid taskVersion')
  const leaseProof = cleanText(input.leaseProof, 128, true)
  if (!/^pfl_[\w-]{43}$/.test(leaseProof)) invalid('Invalid leaseProof')
  const summary = input.summary === undefined ? '' : redactQueueText(cleanText(input.summary, 4000), 4000)
  const resultNoteId = input.resultNoteId == null ? null : positive(input.resultNoteId, 'Invalid resultNoteId')
  if (!summary && !resultNoteId) invalid('Provide summary or resultNoteId')
  return { fencingEpoch, leaseProof, version, taskVersion, summary, resultNoteId }
}

export type SubmitCommand = ReturnType<typeof parseSubmitCommand> & {
  attemptId: number
  agentId: number
  requestId: string
  key: KeyMaterial
  leaseIdHash: string
}

export function parseOwnerActionCommand(action: 'release' | 'retry' | 'cancel', input: Row) {
  allowKeys(input, action === 'cancel'
    ? ['version', 'reason', 'cancelTask']
    : action === 'retry'
      ? ['version', 'reason', 'operationId']
      : ['version', 'reason'])
  const version = positive(input.version, 'Invalid version')
  const reason = input.reason === undefined ? '' : redactQueueText(cleanText(input.reason, 500), 500)
  const cancelTask = action === 'cancel' ? Boolean(input.cancelTask) : false
  const operationId = action === 'retry' && input.operationId !== undefined
    ? assertNoRawSecret(cleanText(input.operationId, 128, true), 'operationId')
    : undefined
  return { action, version, reason, cancelTask, operationId }
}

export type OwnerActionCommand = ReturnType<typeof parseOwnerActionCommand> & {
  taskId: number
  requestId: string
}

export function isPolicyAutoRetryable(policy: string): boolean {
  return policy === 'safe_readonly' || policy === 'idempotent'
}

export function isAttemptActive(state: string): boolean {
  return state === 'leased' || state === 'running'
}

export function canAutoRetry(params: {
  policy: string
  autoRetry: boolean
  attemptNo: number
  maxAttempts: number
  retryClass?: string | null
}): boolean {
  if (!params.autoRetry || !isPolicyAutoRetryable(params.policy)) return false
  if (params.attemptNo >= params.maxAttempts) return false
  if (params.retryClass && params.retryClass !== params.policy) {
    // 显式 fail 必须声明匹配的安全重试类别，绝不自动重试 none / transient_unknown / 不匹配副作用。
    return false
  }
  return true
}

export function isSafeIdempotencyKey(key: string | undefined): key is string {
  return typeof key === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(key)
}

export interface QueueStore {
  available(agentId: number, filter: { limit: number; cursor?: QueueCursor }): Promise<{ items: Row[]; nextCursor: string | null }>
  getAttempt(attemptId: number, agentId: number): Promise<Row>
  listTaskAttempts(taskId: number): Promise<Row>
  claim(cmd: ClaimCommand): Promise<{ result: Row; replayed: boolean; event?: QueueEvent }>
  heartbeat(cmd: HeartbeatCommand): Promise<{ result: Row; replayed: boolean }>
  fail(cmd: FailCommand): Promise<{ result: Row; replayed: boolean; event?: QueueEvent }>
  submit(cmd: SubmitCommand): Promise<{ result: Row; replayed: boolean; event?: QueueEvent }>
  ownerAction(cmd: OwnerActionCommand): Promise<{ result: Row; event?: QueueEvent }>
  expireDue(limit?: number): Promise<{ expired: number; requeued: number; unknown: number; events: QueueEvent[] }>
  lookupReceipt(agentId: number, keyHash: string): Promise<Row | undefined>
}
