export const TASK_DETAIL_POLL_MS = 5000
export const TASK_AUTO_REFRESH_COOLDOWN_MS = 1000

export type TaskSyncState = 'idle' | 'synced' | 'partial' | 'offline' | 'error'
export type TaskRefreshMode = 'initial' | 'manual' | 'recover' | 'auto'

export type TaskSyncCandidate = {
  status: string
  version: number
  assigneeKind: string
  queueEnabled?: boolean
  queueFencingEpoch?: number
  queueState?: string
}

export type QueueAttemptSnapshot = {
  id?: number
  attemptNo: number
  state: string
  version: number
  lastHeartbeat: string
  leaseUntil: string
  progressSummary: string
  checkpointRef: string | null
  externalRunId: string | null
}

export type QueueSnapshot = {
  queueState: string
  activeAttempt: QueueAttemptSnapshot | null
  attempts: QueueAttemptSnapshot[]
}

export type TaskDraftState = {
  editorDirty: boolean
  noteBody: string
  summary: string
  hasResultNote: boolean
  reason: string
  queueReason: string
}

export const EMPTY_TASK_DRAFTS: TaskDraftState = {
  editorDirty: false,
  noteBody: '',
  summary: '',
  hasResultNote: false,
  reason: '',
  queueReason: '',
}

export function shouldLoadTaskQueue(task: Pick<TaskSyncCandidate, 'queueEnabled' | 'queueFencingEpoch' | 'queueState'>): boolean {
  return Boolean(task.queueEnabled || (task.queueFencingEpoch ?? 0) > 0 || (task.queueState && task.queueState !== 'idle'))
}

/** 仅在未关闭且存在外部 Agent/队列变更可能时启用轻量自动刷新。 */
export function shouldAutoPollTask(task: TaskSyncCandidate | undefined, queue?: QueueSnapshot): boolean {
  if (!task) return false
  if (task.status === 'done' || task.status === 'cancelled') return false
  if (task.assigneeKind === 'agent') return true
  if (shouldLoadTaskQueue(task)) return true
  return Boolean(queue?.activeAttempt)
}

export function hasTaskDraft(drafts: TaskDraftState): boolean {
  return Boolean(
    drafts.editorDirty
    || drafts.noteBody.trim().length > 0
    || drafts.summary.trim().length > 0
    || drafts.hasResultNote
    || drafts.reason.trim().length > 0
    || drafts.queueReason.trim().length > 0,
  )
}

/**
 * 服务端 task.version 变化且本地有未保存草稿时延后覆盖：
 * - auto / manual：始终延后，保护所有草稿并提示检查/应用；
 * - recover（409 后点「刷新记录」）：仅当编辑表单本身脏时延后，其余纯文本草稿在视图更新后保留；
 * - initial：首次加载直接应用；
 * - 纯 heartbeat（version 未变）：不延后，实时更新只读租约/进展且不打断草稿。
 */
export function shouldDeferTaskUpdate(
  currentVersion: number | undefined,
  nextVersion: number,
  drafts: TaskDraftState,
  mode: TaskRefreshMode,
): boolean {
  if (mode === 'initial' || currentVersion === undefined) return false
  if (nextVersion === currentVersion) return false
  if (mode === 'recover') return drafts.editorDirty
  return hasTaskDraft(drafts)
}

export function classifySyncFailure(err: unknown, online = typeof navigator !== 'undefined' ? navigator.onLine : true): 'offline' | 'error' {
  if (online === false) return 'offline'
  const status = (err as { status?: number } | null | undefined)?.status
  if (typeof status === 'number') return 'error'
  if (err instanceof TypeError) return 'offline'
  return 'error'
}

export function shouldSkipAutoRefresh(opts: {
  inFlight: boolean
  lastAttemptAt: number
  now: number
  cooldownMs?: number
}): boolean {
  if (opts.inFlight) return true
  const cooldown = opts.cooldownMs ?? TASK_AUTO_REFRESH_COOLDOWN_MS
  return opts.lastAttemptAt > 0 && opts.now - opts.lastAttemptAt < cooldown
}

export type TaskDiffSource = {
  version: number
  title: string
  description: string
  status: string
  priority: string
  assigneeKind: string
  assigneeId: string
  assigneeName: string
  queueState?: string
  deliverySummary?: string
  reviewNote?: string
}

export type TaskDiffKey =
  | 'status'
  | 'queueState'
  | 'assignee'
  | 'priority'
  | 'title'
  | 'description'
  | 'delivery'
  | 'review'
  | 'progress'

export function getTaskUpdateFields(
  current: TaskDiffSource,
  next: TaskDiffSource,
  currentQueue?: QueueSnapshot,
  nextQueue?: QueueSnapshot,
): TaskDiffKey[] {
  const changed: TaskDiffKey[] = []
  if (current.status !== next.status) changed.push('status')
  const prevQState = currentQueue?.queueState ?? current.queueState ?? 'idle'
  const nextQState = nextQueue?.queueState ?? next.queueState ?? 'idle'
  if (prevQState !== nextQState) changed.push('queueState')
  if (current.assigneeKind !== next.assigneeKind || current.assigneeId !== next.assigneeId) changed.push('assignee')
  if (current.priority !== next.priority) changed.push('priority')
  if (current.title !== next.title) changed.push('title')
  if (current.description !== next.description) changed.push('description')
  if ((current.deliverySummary ?? '') !== (next.deliverySummary ?? '')) changed.push('delivery')
  if ((current.reviewNote ?? '') !== (next.reviewNote ?? '')) changed.push('review')
  const prevAttempt = currentQueue?.activeAttempt ?? currentQueue?.attempts?.[0]
  const nextAttempt = nextQueue?.activeAttempt ?? nextQueue?.attempts?.[0]
  if (
    prevAttempt?.attemptNo !== nextAttempt?.attemptNo
    || prevAttempt?.state !== nextAttempt?.state
    || prevAttempt?.version !== nextAttempt?.version
    || prevAttempt?.progressSummary !== nextAttempt?.progressSummary
    || prevAttempt?.checkpointRef !== nextAttempt?.checkpointRef
    || prevAttempt?.lastHeartbeat !== nextAttempt?.lastHeartbeat
  ) {
    changed.push('progress')
  }
  return changed
}
