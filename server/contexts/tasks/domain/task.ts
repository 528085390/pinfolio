import { ConflictError, ForbiddenError, ValidationError } from '../../../shared/domain/errors.js'
import { shanghaiDay } from '../../../../shared/expiry.js'
import { taskExecutionStates, type TaskExecutionState } from '../../../../shared/kettu.js'

export type Row = Record<string, unknown>
export type Fields = Record<string, number | string | null>
export type Actor = { requestId: string; agentId?: number }
export type Action = 'create' | 'update' | 'submit' | 'approve' | 'reject' | 'cancel' | 'reopen' | 'add_dependency' | 'remove_dependency' | 'note_add' | 'note_undo'
export type Key = { keyHash: string; inputHash: string }
export type Receipt = { id: number; version: number; status: string; updatedAt: string; resultNoteId?: number; noteId?: number; revertedNoteId?: number }
const statuses = ['todo','doing','in_review','done','cancelled']
const invalid = (): never => { throw new ValidationError('Invalid task input') }
export function conflict(message = 'Task changed. Refresh before continuing.'): never { throw new ConflictError(message) }
export function id(value: unknown) {
  const n = Number(value)
  return Number.isSafeInteger(n) && n > 0 && (n === value || String(n) === value) ? n : invalid()
}
function text(value: unknown, max: number, required = false) {
  if (typeof value !== 'string' || value.length > max || /\0|[\uD800-\uDFFF]/u.test(value) ||
    (required && !value.trim())) invalid()
  return (value as string).trim()
}
function one(value: unknown, allowed: string[]) {
  return typeof value === 'string' && allowed.includes(value) ? value : invalid()
}
function fields(input: Row, allowed: string[]) {
  if (Object.keys(input).some(k => !allowed.includes(k))) invalid()
}
function day(s: string) {
  if (!/^\d{4}-\d\d-\d\d$/.test(s) || s.startsWith('0000') || !Number.isFinite(Date.parse(s)) ||
    new Date(s).toISOString().slice(0,10) !== s) invalid()
  return s
}
function instant(s: string) {
  day(s.slice(0,10))
  if (!/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(s)
      || !Number.isFinite(Date.parse(s))) invalid()
  return new Date(s).toISOString()
}
export function calendar(now: Date) {
  const today = shanghaiDay(now)
  const start = Date.parse(today + 'T00:00:00+08:00')
  return { today, now: now.toISOString(), start: new Date(start).toISOString(), end: new Date(start + 86400000).toISOString() }
}
function queueCursor(value: unknown) {
  const parts = /^([012])_(-?\d{1,16})_(\d+)$/.exec(text(value, 48, true))
  if (!parts || !Number.isSafeInteger(Number(parts[2]))) return invalid()
  return { rank: Number(parts[1]), deadline: Number(parts[2]), id: id(parts[3]) }
}
export function filters(input: Row, agentId?: number) {
  fields(input, ['view','status','assignee','priority','q','limit','cursor',...(!agentId ? ['projectId','blocked','execution'] : [])])
  const limit = id(input.limit ?? 20)
  if (limit > 50) invalid()
  const view = one(input.view ?? 'all', ['today','overdue','in_review','done','all', ...(!agentId && input.projectId !== undefined ? ['next','undated'] : [])])
  const status = input.status === undefined ? undefined : one(input.status, statuses)
  const execution = input.execution === undefined ? undefined : one(input.execution, [...taskExecutionStates]) as TaskExecutionState
  const queue = view === 'next' || view === 'today' || view === 'overdue' || (view === 'all' && status === 'todo')
  return { agentId, limit, view, status, execution, queue,
    projectId: input.projectId === undefined ? undefined : id(input.projectId),
    blocked: input.blocked === undefined ? undefined : one(input.blocked, ['true']),
    q: text(input.q ?? '', 200),
    priority: input.priority === undefined ? undefined : one(input.priority, ['low','normal','high']),
    cursor: input.cursor === undefined ? undefined : queue ? queueCursor(input.cursor) : id(input.cursor),
    assignee: input.assignee === undefined || input.assignee === 'owner' ? input.assignee
      : String(id(text(input.assignee, 40).replace(/^agent:/,''))) }
}
export function candidateFilters(input: Row) {
  fields(input, ['kind','q','status','taskId','cursor'])
  const kind = one(input.kind, ['task','note'])
  return { kind, q: text(input.q ?? '', 200),
    status: input.status === undefined ? undefined : one(input.status, kind === 'task' ? statuses : ['active','done']),
    taskId: input.taskId === undefined ? undefined : id(input.taskId),
    cursor: input.cursor === undefined ? undefined : id(input.cursor) }
}

export function command(action: Action, input: Row, actor: Actor, target?: string) {
  const agent = actor.agentId
  const create = action === 'create'
  const patch: Fields = {}
  const edge = action === 'add_dependency' || action === 'remove_dependency'
  if (agent && !['create','update','submit','note_add','note_undo'].includes(action)) throw new ForbiddenError()
  if (create || action === 'update') {
    const queueFields = ['queueEnabled', 'queuePolicy', 'queueMaxAttempts', 'queueLeaseTtlS', 'queueAutoRetry']
    if (agent && (queueFields.some(k => k in input) || 'assigneeKind' in input || 'assigneeId' in input || 'priority' in input && !create ||
      (!create && (Object.keys(input).some(k => !['version','status'].includes(k)) ||
      ('status' in input && input.status !== 'doing'))))) throw new ForbiddenError()
    fields(input, ['title','description','priority','dueDate','dueAt','assigneeKind','assigneeId',
      ...(!agent ? queueFields : []),
      ...(create ? ['sourceKind','sourceId', ...(!agent ? ['dependsOnTaskId','projectId','projectVersion'] : [])] : ['version','status'])])
    if (create || 'title' in input) patch.title = text(input.title, 200, true)
    if ('description' in input) patch.description = text(input.description, 20000)
    if ('priority' in input) patch.priority = one(input.priority, ['low','normal','high'])
    if ('dueDate' in input || 'dueAt' in input) {
      if (input.dueDate != null && input.dueAt != null) invalid()
      patch.due_date = input.dueDate == null ? null : day(text(input.dueDate,10))
      patch.due_at = input.dueAt == null ? null : instant(text(input.dueAt,40))
    }
    if (create || 'assigneeKind' in input || 'assigneeId' in input) {
      const kind = agent ? 'agent' : one(input.assigneeKind ?? (input.assigneeId && input.assigneeId !== 'owner' ? 'agent' : 'owner'), ['owner','agent'])
      if (kind === 'owner' && input.assigneeId != null && input.assigneeId !== 'owner') invalid()
      patch.assignee_kind = kind
      patch.assignee_id = kind === 'owner' ? 'owner' : String(agent ?? id(input.assigneeId))
    }
    if (create) {
      if ('projectId' in input || 'projectVersion' in input) {
        patch.project_id = id(input.projectId)
        id(input.projectVersion)
      }
      patch.source_kind = one(input.sourceKind ?? 'manual', ['manual','note'])
      if (patch.source_kind === 'note') patch.source_id = id(input.sourceId)
      else if ('sourceId' in input) invalid()
    }
    if ('queueEnabled' in input) {
      if (typeof input.queueEnabled !== 'boolean') invalid()
      patch.queue_enabled = input.queueEnabled ? 1 : 0
    }
    if ('queuePolicy' in input) patch.queue_policy = one(input.queuePolicy, ['manual_only','safe_readonly','idempotent'])
    if ('queueMaxAttempts' in input) {
      const n = id(input.queueMaxAttempts)
      if (n > 20) invalid()
      patch.queue_max_attempts = n
    }
    if ('queueLeaseTtlS' in input) {
      const n = id(input.queueLeaseTtlS)
      if (n < 30 || n > 86400) invalid()
      patch.queue_lease_ttl_s = n
    }
    if ('queueAutoRetry' in input) {
      if (typeof input.queueAutoRetry !== 'boolean') invalid()
      patch.queue_auto_retry = input.queueAutoRetry ? 1 : 0
    }
    if ('status' in input) patch.status = one(input.status, ['doing','done'])
    if (!Object.keys(patch).length) invalid()
  } else if (action === 'submit') {
    fields(input, ['version','summary','resultNoteId'])
    patch.delivery_summary = text(input.summary ?? '', 4000) || null
    patch.result_note_id = input.resultNoteId == null ? null : id(input.resultNoteId)
    if (!patch.delivery_summary && !patch.result_note_id) invalid()
  } else if (edge) {
    fields(input, ['version','dependsOnTaskId'])
  } else if (action === 'note_add') {
    fields(input, ['version','body'])
    const noteBody = text(input.body, 4000, true)
    if (/pfa_[\w-]{43}/.test(noteBody)) invalid()
    patch.body = noteBody
  } else if (action === 'note_undo') {
    fields(input, ['version','noteId'])
    patch.note_id = id(input.noteId)
  } else {
    fields(input, ['version','reason','reviewNote'])
    if ('reason' in input && 'reviewNote' in input) invalid()
    patch.review_note = text(input.reason ?? input.reviewNote ?? '', 2000, action === 'reject' || action === 'reopen') || null
  }
  return { ...actor, action, patch, projectVersion: patch.project_id ? id(input.projectVersion) : undefined, target: create ? undefined : id(target),
    version: create || (edge && input.version === undefined) ? undefined : id(input.version),
    dependency: edge || (create && 'dependsOnTaskId' in input) ? id(input.dependsOnTaskId) : undefined }
}
export type Command = ReturnType<typeof command> & { key?: Key }

// 只允许显式决策改变终态。依赖取事务内的实时状态。
export function transition(cmd: Command, row: Row, now: string) {
  if (cmd.version !== undefined && cmd.version !== row.version) conflict()
  const patch = { ...cmd.patch }
  const status = row.status
  const open = status === 'todo' || status === 'doing'
  switch (cmd.action) {
    case 'submit':
      if (!open) conflict()
      Object.assign(patch, { status: 'in_review', submitted_at: now })
      break
    case 'approve':
      if (status !== 'in_review' && !(open && row.assignee_kind === 'owner')) conflict()
      Object.assign(patch, { status: 'done', completed_at: now })
      break
    case 'reject':
      if (status !== 'in_review') conflict()
      patch.status = 'doing'
      break
    case 'cancel':
      if (!open && status !== 'in_review') conflict()
      Object.assign(patch, { status: 'cancelled', cancelled_at: now })
      break
    case 'reopen':
      if (status !== 'done' && status !== 'cancelled') conflict()
      Object.assign(patch, { status: 'todo', completed_at: null, cancelled_at: null, submitted_at: null,
        delivery_summary: null, result_note_id: null })
      break
    case 'update':
      if (!open || (patch.status === 'doing' && status !== 'todo')) conflict()
      if (patch.status === 'done') {
        if (row.assignee_kind !== 'owner' || patch.assignee_kind === 'agent') conflict()
        patch.completed_at = now
      }
      break
    default:
      if (!open && status !== 'in_review') conflict()
  }
  if (row.blocked && patch.status && ['doing','in_review','done'].includes(String(patch.status))) {
    conflict('Task blocked by unfinished prerequisites')
  }
  return patch
}

export interface TaskStore {
  list(filter: ReturnType<typeof filters>): Promise<{ items: Row[]; nextCursor: string | null; total: number }>
  candidates(filter: ReturnType<typeof candidateFilters>): Promise<{ items: Row[]; nextCursor: string | null }>
  get(id: number, agentId?: number): Promise<Row>
  /** 是否已有「收录 → 任务 → 交付」链路（源于收件箱且已提交/完成）；供 Today 教程自动收起。 */
  workflowComplete?(): Promise<{ completed: boolean }>
  write(cmd: Command): Promise<{ result: Receipt; replayed: boolean }>
  addNote?(cmd: Command): Promise<{ result: Receipt; replayed: boolean }>
  undoNote?(cmd: Command): Promise<{ result: Receipt; replayed: boolean }>
}
