import type { QueryExecutor, UnitOfWork } from '../../../shared/domain/unit-of-work.js'
import { ConflictError, ForbiddenError, NotFoundError, UnauthorizedError } from '../../../shared/domain/errors.js'
import { authorize, type Agent } from '../../identity/domain/agent.js'
import { identity, taskRange, visible } from '../../identity/infrastructure/agent-store.js'
import { calendar, conflict, id, transition, type Command, type Fields, type Receipt, type Row, type TaskStore } from '../domain/task.js'
import { decodeTrace } from '../../queue/domain/work-trace.js'
import { classifyTaskExecution, workErrorCode, type TaskExecutionHint } from '../../../../shared/kettu.js'
import { noteHeading } from '../../../../shared/note-preview.js'
import { notePreviewLabels, t } from '../../../i18n.js'

type Value = string | number | null
type Statement = { sql: string; args: Value[] }
type Rows = readonly Row[]
type Steps<T> = Generator<Statement,T,Rows>
const query = (sql: string, ...args: Value[]): Statement => ({ sql, args })
const iso = (v: unknown) => new Date(v as string).toISOString()
const unavailable = () => new NotFoundError('Task unavailable')
const blocked = `EXISTS(SELECT 1 FROM task_dependencies d JOIN tasks p ON p.id=d.depends_on_task_id
  WHERE d.task_id=tasks.id AND p.status<>'done')`
const columns = `tasks.*, ${blocked} AS blocked`
const select = 'SELECT ' + columns + ' FROM tasks'
const attemptJoins = `LEFT JOIN queue_attempts active_qa
    ON active_qa.task_id = tasks.id AND active_qa.state IN ('leased','running')
  LEFT JOIN queue_attempts latest_qa
    ON latest_qa.id = (
      SELECT qa2.id FROM queue_attempts qa2
      WHERE qa2.task_id = tasks.id
      ORDER BY qa2.attempt_no DESC, qa2.id DESC
      LIMIT 1
    )`
const attemptColumns = `active_qa.id AS active_attempt_id,
  active_qa.state AS active_attempt_state,
  active_qa.lease_until AS active_lease_until,
  active_qa.last_heartbeat AS active_last_heartbeat,
  active_qa.progress_summary AS active_progress_summary,
  active_qa.failure_code AS active_failure_code,
  latest_qa.state AS latest_attempt_state,
  latest_qa.lease_until AS latest_lease_until,
  latest_qa.last_heartbeat AS latest_last_heartbeat,
  latest_qa.progress_summary AS latest_progress_summary,
  latest_qa.failure_code AS latest_failure_code`
const selectWithAttempt = `SELECT ${columns}, ${attemptColumns} FROM tasks ${attemptJoins}`

function present(row: Row, now: ReturnType<typeof calendar>, detail = false, includeHint = false) {
  const nowMs = Date.parse(now.now)
  const dueAt = row.due_at ? iso(row.due_at) : null
  const active = row.status !== 'done' && row.status !== 'cancelled'
  const queueState = String(row.queue_state ?? 'idle')
  const hasActiveAttempt = row.active_attempt_id != null
  const activeTrace = hasActiveAttempt ? decodeTrace(String(row.active_progress_summary ?? '')) : null
  const activeAttempt = hasActiveAttempt ? {
    state: String(row.active_attempt_state),
    leaseUntil: row.active_lease_until ? iso(row.active_lease_until) : null,
    lastHeartbeat: row.active_last_heartbeat ? iso(row.active_last_heartbeat) : null,
    kettu: activeTrace,
  } : null
  const execution = classifyTaskExecution({ status: String(row.status), queueState }, activeAttempt, nowMs)
  let executionHint: TaskExecutionHint | undefined
  if (includeHint && (hasActiveAttempt || execution.executionState === 'recovery')) {
    const useLatest = !hasActiveAttempt && row.latest_attempt_state != null
    const trace = hasActiveAttempt
      ? activeTrace
      : (useLatest ? decodeTrace(String(row.latest_progress_summary ?? '')) : null)
    const leaseUntilRaw = hasActiveAttempt ? row.active_lease_until : (useLatest ? row.latest_lease_until : null)
    const failureRaw = hasActiveAttempt ? row.active_failure_code : (useLatest ? row.latest_failure_code : null)
    const failureCode = workErrorCode(failureRaw) ? failureRaw : null
    const attemptStateRaw = hasActiveAttempt ? row.active_attempt_state : (useLatest ? row.latest_attempt_state : null)
    if (leaseUntilRaw != null || attemptStateRaw != null || failureCode != null || trace) {
      executionHint = {
        leaseUntil: leaseUntilRaw ? iso(leaseUntilRaw) : null,
        attemptState: attemptStateRaw == null ? null : String(attemptStateRaw),
        failureCode,
        deliveryStage: trace?.deliveryStage ?? null,
        deliveryError: trace?.deliveryError ?? null,
        lastWorkStatus: trace?.status ?? null,
      }
    }
  }
  return { id: id(row.id), title: row.title, priority: row.priority, status: row.status, version: row.version,
    dueDate: row.due_date, dueAt, blocked: !!row.blocked,
    overdue: active && (dueAt ? dueAt < now.now : !!row.due_date && String(row.due_date) < now.today),
    assigneeKind: row.assignee_kind, assigneeId: row.assignee_id, assigneeName: row.assignee_name,
    queueEnabled: Boolean(row.queue_enabled),
    queuePolicy: String(row.queue_policy ?? 'manual_only'),
    queueMaxAttempts: Number(row.queue_max_attempts ?? 1),
    queueLeaseTtlS: Number(row.queue_lease_ttl_s ?? 300),
    queueFencingEpoch: Number(row.queue_fencing_epoch ?? 0),
    queueState,
    queueAutoRetry: Boolean(row.queue_auto_retry),
    executionState: execution.executionState,
    executionStage: execution.executionStage,
    ...(executionHint ? { executionHint } : {}),
    createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
    ...(detail ? { description: row.description, createdByKind: row.created_by_kind, createdById: row.created_by_id,
      createdByName: row.created_by_name, deliverySummary: row.delivery_summary, reviewNote: row.review_note,
      submittedAt: row.submitted_at && iso(row.submitted_at), completedAt: row.completed_at && iso(row.completed_at),
      cancelledAt: row.cancelled_at && iso(row.cancelled_at) } : {}) }
}

function* reader(agentId?: number, lock = ''): Steps<Agent | undefined> {
  if (!agentId) return
  const [row] = yield query('SELECT id,scopes,expires_at,revoked_at,name FROM agent_tokens WHERE id=?' + lock, agentId)
  if (!row) throw new UnauthorizedError()
  const agent = identity(row)
  authorize(agent, 'tasks:read')
  return agent
}

function* noteAvailable(noteId: number, agent?: Agent, lock = ''): Steps<boolean> {
  if (agent && !agent.scopes.includes('notes:read')) return false
  const range = agent ? visible(agent) : { sql: 'TRUE', args: [] }
  return !!(yield query('SELECT id FROM notes WHERE id=? AND NOT archived AND ' + range.sql + lock, noteId, ...range.args)).length
}

function pattern(q: string) {
  return '%' + q.replace(/[!%_]/g, '!$&') + '%'
}

function match(field: string, pg: boolean) {
  return field + (pg ? ' COLLATE "C" ILIKE' : ' LIKE') + " ? ESCAPE '!'"
}

// 仅所有者路由。创建时还未加入项目，只能选择同样未分组的前置任务。
function* candidates(f: Parameters<TaskStore['candidates']>[0], pg: boolean): Steps<Awaited<ReturnType<TaskStore['candidates']>>> {
  const task = f.kind === 'task'
  const title = task ? 'title' : 'content'
  const status = task ? 'status' : "CASE WHEN done THEN 'done' ELSE 'active' END"
  const where = [match(title, pg)]
  const args: Value[] = [pattern(f.q)]
  if (!task) where.push('NOT archived')
  else if (f.taskId) {
    where.push('id<>?', 'EXISTS (SELECT 1 FROM tasks src WHERE src.id=? AND src.project_id IS NOT DISTINCT FROM tasks.project_id)',
      'NOT EXISTS (SELECT 1 FROM task_dependencies d WHERE d.task_id=? AND d.depends_on_task_id=tasks.id)')
    args.push(f.taskId, f.taskId, f.taskId)
  } else where.push('project_id IS NULL')
  if (f.status) { where.push(status + '=?'); args.push(f.status) }
  if (f.cursor) { where.push('id<?'); args.push(f.cursor) }
  const rows = yield query('SELECT id,' + (task ? 'substr(title,1,200)' : 'content') + ' AS label,' + status + ' AS status FROM ' +
    (task ? 'tasks' : 'notes') + ' WHERE ' + where.join(' AND ') + ' ORDER BY id DESC LIMIT 21', ...args)
  // 便签候选只返回安全标题（Markdown 标题或「无标题」），绝不把原文首行当标题回传。
  return {
    items: rows.slice(0,20).map(r => ({
      id: id(r.id),
      status: r.status,
      title: task ? String(r.label ?? '') : (noteHeading(String(r.label ?? ''), undefined, notePreviewLabels()) || t('无标题')),
    })),
    nextCursor: rows.length > 20 ? String(rows[19].id) : null,
  }
}

function* list(filter: Parameters<TaskStore['list']>[0], pg: boolean): Steps<Awaited<ReturnType<TaskStore['list']>>> {
  const range = taskRange(yield* reader(filter.agentId))
  const where = [range.sql]
  const args: Value[] = [...range.args]
  const add = (sql: string, ...values: Value[]) => { where.push(sql); args.push(...values) }
  const now = calendar(new Date())
  const includeHint = !filter.agentId
  if (filter.q) add('(' + match('tasks.title', pg) + ' OR ' + match('tasks.description', pg) + ')', pattern(filter.q), pattern(filter.q))
  if (filter.projectId) add('tasks.project_id=?', filter.projectId)
  if (filter.blocked) add(blocked)
  if (filter.priority) add('tasks.priority=?', filter.priority)
  if (filter.status) add('tasks.status=?', filter.status)
  if (filter.assignee) add('tasks.assignee_id=?', filter.assignee)
  if (filter.view === 'today' || filter.view === 'overdue') {
    add("tasks.status NOT IN ('done','cancelled')")
    if (filter.view === 'today') add('(tasks.due_date=? OR (tasks.due_at>=? AND tasks.due_at<?))', now.today, now.start, now.end)
    else add('(tasks.due_date<? OR tasks.due_at<?)', now.today, now.now)
  } else if (filter.view === 'next') add("tasks.status NOT IN ('done','cancelled')")
  else if (filter.view === 'undated') add('tasks.due_at IS NULL AND tasks.due_date IS NULL')
  else if (filter.view !== 'all') add('tasks.status=?', filter.view)
  if (filter.execution === 'queued') {
    add("tasks.status IN ('todo','doing') AND tasks.queue_state = 'queued' AND active_qa.id IS NULL")
  } else if (filter.execution === 'manual') {
    add("tasks.status = 'doing' AND tasks.queue_state IN ('idle','submitted') AND active_qa.id IS NULL")
  } else if (filter.execution === 'running' || filter.execution === 'recovery') {
    add("tasks.status IN ('todo','doing') AND (active_qa.id IS NOT NULL OR tasks.queue_state IN ('unknown','failed','leased','running'))")
  }
  const { limit, cursor } = filter

  // 上海自然日按当日最后一毫秒排序。两个驱动统一为 UTC 毫秒，无截止排在同级最后。
  const deadline = pg
    ? `CAST(EXTRACT(EPOCH FROM COALESCE(tasks.due_at, (tasks.due_date || 'T15:59:59.999Z')::timestamptz)) * 1000 AS BIGINT)`
    : `CAST(ROUND(unixepoch(COALESCE(tasks.due_at, tasks.due_date || 'T15:59:59.999Z'), 'subsec') * 1000) AS INTEGER)`
  const sortColumns = filter.queue ? `, CASE tasks.priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END AS urgency,
      COALESCE(${deadline}, 8640000000000000) AS deadline` : ''
  const order = filter.queue ? 'page.urgency, page.deadline, page.id DESC' : 'page.id DESC'
  const needsAttemptJoinInWhere = Boolean(filter.execution)

  // running / recovery 需结合 active_qa 的租约过期时间与 @kettu/1 工作回执派生，
  // 在 SQLite 与 PG17 间共用同一只读分类逻辑，保证双端 100% 一致且准确计数与翻页。
  if (filter.execution === 'running' || filter.execution === 'recovery') {
    const candOrder = filter.queue ? 'urgency, deadline, id DESC' : 'id DESC'
    const candidates = yield query(`SELECT ${columns}, ${attemptColumns}
        ${filter.projectId ? `, (SELECT p.title FROM task_dependencies d JOIN tasks p ON p.id=d.depends_on_task_id
          WHERE d.task_id=tasks.id AND p.status<>'done' ORDER BY p.id LIMIT 1) AS blocker` : ''}${sortColumns}
        ${filter.agentId ? '' : ', (SELECT name FROM projects WHERE id=tasks.project_id) AS project_name'}
      FROM tasks ${attemptJoins}
      WHERE ${where.join(' AND ')}
      ORDER BY ${candOrder}`, ...args)
    const matched: Array<{ row: Row; presented: ReturnType<typeof present> }> = []
    for (const r of candidates) {
      const p = present(r, now, false, includeHint)
      if (p.executionState !== filter.execution) continue
      matched.push({
        row: r,
        presented: {
          ...p,
          ...(r.blocker ? { blocker: r.blocker } : {}),
          ...(r.project_name ? { projectId: id(r.project_id), projectName: r.project_name } : {}),
        },
      })
    }
    const afterCursor = matched.filter(({ row }) => {
      if (!cursor) return true
      if (typeof cursor === 'object') {
        const u = Number(row.urgency), d = Number(row.deadline), rid = -Number(row.id)
        const cu = cursor.rank, cd = cursor.deadline, cid = -cursor.id
        return u > cu || (u === cu && d > cd) || (u === cu && d === cd && rid > cid)
      }
      return Number(row.id) < cursor
    })
    const slice = afterCursor.slice(0, limit)
    const last = slice.at(-1)?.row
    return {
      total: matched.length,
      items: slice.map(x => x.presented),
      nextCursor: afterCursor.length <= limit ? null : filter.queue ? [last!.urgency, last!.deadline, last!.id].join('_') : String(last!.id),
    }
  }

  const after = typeof cursor === 'object' ? 'WHERE (urgency, deadline, -id) > (?, ?, ?)' : cursor ? 'WHERE id<?' : ''
  if (typeof cursor === 'object') args.push(cursor.rank, cursor.deadline, -cursor.id)
  else if (cursor) args.push(cursor)
  const eligibleJoin = needsAttemptJoinInWhere
    ? `LEFT JOIN queue_attempts active_qa ON active_qa.task_id = tasks.id AND active_qa.state IN ('leased','running')`
    : ''
  // 先限定可见集合，再计数和按完整排序键翻页。项目名只在所有者列表读取。
  const rows = yield query(`WITH eligible AS (
    SELECT tasks.id${sortColumns} FROM tasks ${eligibleJoin} WHERE ${where.join(' AND ')}
  ), page AS (
    SELECT * FROM eligible page ${after} ORDER BY ${order} LIMIT ?
  )
  SELECT ${columns}, totals.total, ${attemptColumns}
    ${filter.projectId ? `, (SELECT p.title FROM task_dependencies d JOIN tasks p ON p.id=d.depends_on_task_id
      WHERE d.task_id=tasks.id AND p.status<>'done' ORDER BY p.id LIMIT 1) AS blocker` : ''}${filter.queue ? ', page.urgency, page.deadline' : ''}
    ${filter.agentId ? '' : ', (SELECT name FROM projects WHERE id=tasks.project_id) AS project_name'}
  FROM (SELECT COUNT(*) AS total FROM eligible) totals
  LEFT JOIN page ON TRUE
  LEFT JOIN tasks ON tasks.id=page.id
  ${attemptJoins}
  ORDER BY ${order}`, ...args, limit + 1)
  const last = rows[limit-1]
  return {
    total: Number(rows[0].total),
    items: rows[0].id == null ? [] : rows.slice(0, limit).map(r => ({ ...present(r, now, false, includeHint), ...(r.blocker ? { blocker: r.blocker } : {}),
      ...(r.project_name ? { projectId: id(r.project_id), projectName: r.project_name } : {}) })),
    nextCursor: rows.length <= limit ? null : filter.queue ? [last.urgency, last.deadline, last.id].join('_') : String(last.id),
  }
}

function* get(target: number, agentId?: number): Steps<Row> {
  const agent = yield* reader(agentId)
  const range = taskRange(agent)
  const [row] = yield query(selectWithAttempt + ' WHERE tasks.id=? AND ' + range.sql, target, ...range.args)
  if (!row) throw unavailable()
  const result: Row = present(row, calendar(new Date()), true, !agentId)
  if (!agent || (row.source_kind === 'note' && (yield* noteAvailable(id(row.source_id), agent)))) {
    result.sourceKind = row.source_kind
    result.sourceId = row.source_id && id(row.source_id)
  }
  if (row.result_note_id) {
    const noteId = id(row.result_note_id)
    if (!agent) {
      // 所有者读取任务历史：成果便签归档后仍保留原关联，可只读查看并明确标注归档状态；
      // 只有便签真的不存在时才视为不可用，不能用归档冒充删除。
      const [note] = yield query('SELECT archived FROM notes WHERE id=?', noteId)
      if (!note) {
        result.resultNote = { status: 'unavailable' }
      } else if (note.archived) {
        result.resultNoteId = noteId
        result.resultNote = { status: 'archived', id: noteId, archived: true }
      } else {
        result.resultNoteId = noteId
        result.resultNote = { status: 'available', id: noteId }
      }
    } else if (yield* noteAvailable(noteId, agent)) {
      // 受限 Agent 维持原边界：只暴露已授权且未归档的成果便签，归档/越权都按不可用处理。
      result.resultNoteId = noteId
      result.resultNote = { status: 'available', id: noteId }
    } else result.resultNote = { status: 'unavailable' }
  }
  for (const [key, from, to] of [['dependencies','task_id','depends_on_task_id'],['dependents','depends_on_task_id','task_id']]) {
    const links = yield query('SELECT id,title,status FROM tasks JOIN task_dependencies d ON tasks.id=d.' + to +
      ' WHERE d.' + from + '=? AND ' + range.sql + ' ORDER BY tasks.id', target, ...range.args)
    result[key] = links.map(link => ({ ...link, id: id(link.id) }))
  }
  const history = yield query('SELECT * FROM task_activities WHERE task_id=? ORDER BY id DESC', target)
  result.activities = history.map(r => ({ id: id(r.id), actorId: r.actor_id, actorKind: r.actor_kind, actorName: r.actor_name,
    action: r.action, fromStatus: r.from_status, toStatus: r.to_status, taskVersion: r.task_version,
    requestId: r.request_id, createdAt: iso(r.created_at), summary: r.summary }))
  const notes = yield query('SELECT * FROM task_progress_notes WHERE task_id=? ORDER BY id DESC', target)
  result.progressNotes = notes.map(r => ({
    id: id(r.id),
    taskId: id(r.task_id),
    actorKind: r.actor_kind,
    actorId: r.actor_id,
    actorName: r.actor_name,
    body: r.body,
    revertedById: r.reverted_by_id == null ? null : id(r.reverted_by_id),
    revertsNoteId: r.reverts_note_id == null ? null : id(r.reverts_note_id),
    taskVersion: Number(r.task_version),
    requestId: r.request_id,
    createdAt: iso(r.created_at),
  }))
  const linkEvs = yield query(
    `SELECT e.id, e.publish_seq, e.type, e.source, e.resource_kind, e.resource_id, e.severity, e.summary, e.occurred_at, e.recorded_at, l.created_at AS linked_at
     FROM event_task_links l JOIN domain_events e ON e.id = l.event_id
     WHERE l.task_id=? ORDER BY l.id DESC`,
    target,
  )
  const sourceEvents: Row[] = []
  for (const ev of linkEvs) {
    if (agent) {
      if (!agent.scopes.includes('events:read')) continue
      if (ev.source === 'monitor') {
        if (!agent.scopes.includes('monitors:read')) continue
      } else if (ev.source === 'asset') {
        if (!agent.scopes.includes('assets:read')) continue
      } else if (ev.source === 'task') {
        const refTaskId = Number(ev.resource_id)
        if (!Number.isSafeInteger(refTaskId) || refTaskId <= 0) continue
        const ok = yield query('SELECT id FROM tasks WHERE id=? AND ' + range.sql, refTaskId, ...range.args)
        if (!ok.length) continue
      } else {
        // 显式白名单：backup / host / 未知来源对受限 Agent 默认不可见
        continue
      }
    }
    sourceEvents.push({
      id: id(ev.id),
      publishSeq: Number(ev.publish_seq),
      type: String(ev.type),
      source: String(ev.source),
      resourceKind: String(ev.resource_kind),
      resourceId: String(ev.resource_id),
      severity: String(ev.severity),
      summary: String(ev.summary),
      occurredAt: iso(ev.occurred_at),
      recordedAt: iso(ev.recorded_at),
      linkedAt: iso(ev.linked_at),
    })
  }
  result.sourceEvents = sourceEvents
  return result
}

function* edge(cmd: Command, row: Row, now: string): Steps<void> {
  const target = cmd.target!, dep = cmd.dependency!
  if (dep === target) conflict('Self dependency')
  const [other] = yield query('SELECT project_id FROM tasks WHERE id=?', dep)
  if (!other || other.project_id !== row.project_id) throw unavailable()
  if (cmd.action === 'remove_dependency') {
    if (!(yield query('DELETE FROM task_dependencies WHERE task_id=? AND depends_on_task_id=? RETURNING task_id', target, dep)).length) {
      throw unavailable()
    }
    return
  }
  // UNION 去重，沿前置边检查任意深度的可达性。
  const path = yield query(`WITH RECURSIVE ancestors(node) AS (
    SELECT depends_on_task_id FROM task_dependencies WHERE task_id=?
    UNION SELECT d.depends_on_task_id FROM task_dependencies d JOIN ancestors a ON a.node=d.task_id
  ) SELECT 1 FROM ancestors WHERE node=? LIMIT 1`, dep, target)
  if (path.length) conflict('Dependency cycle')
  if (!(yield query(`INSERT INTO task_dependencies(task_id,depends_on_task_id,created_at) VALUES (?,?,?)
    ON CONFLICT DO NOTHING RETURNING task_id`, target, dep, now)).length) conflict('Dependency already exists')
}

function* record(row: Row, action: string, actor: Fields, from: Value, requestId: string, now: string, summary = ''): Steps<void> {
  yield query(`INSERT INTO task_activities(task_id,actor_kind,actor_id,actor_name,action,from_status,to_status,
    summary,task_version,request_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`, id(row.id), actor.created_by_kind, actor.created_by_id,
    actor.created_by_name, action, from, String(row.status), summary.slice(0, 160), id(row.version), requestId, now)
}

function* insert(fields: Fields, actor: Fields, requestId: string, now: string): Steps<Row> {
  const data = { ...fields, ...actor, created_at: now, updated_at: now }
  const [row] = yield query('INSERT INTO tasks(' + Object.keys(data).join(',') + ') VALUES (' +
    Object.keys(data).map(() => '?').join(',') + ') RETURNING *', ...Object.values(data))
  yield* record(row, 'create', actor, null, requestId, now)
  return row
}

const owner = { created_by_kind: 'owner', created_by_id: 'owner', created_by_name: 'owner' }

export function* fromInbox(
  item: Row,
  description: string,
  requestId: string,
  now: string,
  opts?: {
    title?: string
    priority?: string
    projectId?: number | null
    assigneeKind?: 'owner' | 'agent'
    assigneeId?: string
    assigneeName?: string
    dueDate?: string | null
    dueAt?: string | null
    queueEnabled?: boolean
    queuePolicy?: string
    queueMaxAttempts?: number
    queueLeaseTtlS?: number
    queueAutoRetry?: boolean
  },
): Steps<Row> {
  const assigneeKind = opts?.assigneeKind === 'agent' ? 'agent' : 'owner'
  const queueEnabled = assigneeKind === 'agent' && opts?.queueEnabled === true
  const extra: Fields = {}
  if (assigneeKind === 'agent' && opts?.assigneeId) {
    extra.assignee_kind = 'agent'
    extra.assignee_id = opts.assigneeId
    extra.assignee_name = opts.assigneeName ?? opts.assigneeId
  } else {
    extra.assignee_name = 'owner'
  }
  if (opts?.dueDate) extra.due_date = opts.dueDate
  if (opts?.dueAt) extra.due_at = opts.dueAt
  if (queueEnabled) {
    extra.queue_enabled = 1
    extra.queue_state = 'queued'
    if (opts?.queuePolicy) extra.queue_policy = opts.queuePolicy
    if (opts?.queueMaxAttempts !== undefined) extra.queue_max_attempts = opts.queueMaxAttempts
    if (opts?.queueLeaseTtlS !== undefined) extra.queue_lease_ttl_s = opts.queueLeaseTtlS
    if (opts?.queueAutoRetry !== undefined) extra.queue_auto_retry = opts.queueAutoRetry ? 1 : 0
  }
  return yield* insert({
    title: opts?.title ?? String(item.title),
    priority: opts?.priority ?? String(item.priority),
    description,
    source_kind: 'inbox',
    source_id: id(item.id),
    ...extra,
    ...(opts?.projectId ? { project_id: opts.projectId } : {}),
  }, owner, requestId, now)
}

function* cancelActiveLease(taskId: number, failureCode: string, now: string): Steps<boolean> {
  const cancelled = yield query(
    "UPDATE queue_attempts SET state='cancelled', failure_code=?, release_reason=?, finished_at=?, version=version+1 WHERE task_id=? AND state IN ('leased','running') RETURNING id",
    failureCode, failureCode, now, taskId,
  )
  return cancelled.length > 0
}

function* ensureNotQueueFenced(taskId: number, queueState: unknown): Steps<void> {
  if (String(queueState) === 'unknown') {
    throw new ConflictError('Task execution state is unknown and awaits owner recovery.', { code: 'lease_required' })
  }
  const active = yield query(
    "SELECT id FROM queue_attempts WHERE task_id=? AND state IN ('leased','running') LIMIT 1",
    taskId,
  )
  if (active.length) {
    throw new ConflictError('Task is locked by an active queue lease. Use queue endpoints or wait for owner release.', { code: 'lease_required' })
  }
}

function* mutate(cmd: Command, pg: boolean): Steps<{ result: Receipt; replayed: boolean }> {
  const { agentId, key, requestId, target } = cmd
  const action = 'task_' + cmd.action
  const lock = pg ? ' FOR UPDATE' : ''
  // 状态变更与依赖编辑共享图锁。所有者键与收件箱共用同一唯一索引和锁。
  if (pg) {
    if (!agentId) yield query("SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext('inbox:owner'))")
    yield query("SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext('task_dependencies'))")
  }
  const agent = yield* reader(agentId, lock)
  if (agent) authorize(agent, 'tasks:write')
  const range = taskRange(agent)
  if (key) {
    const [prior] = yield query('SELECT * FROM agent_audit WHERE key_hash=? AND agent_id ' +
      (agentId ? '=?' : 'IS NULL'), key.keyHash, ...(agentId ? [agentId] : []))
    if (prior) {
      if (prior.input_hash !== key.inputHash || prior.action !== action) conflict('Idempotency key reused')
      const result: Receipt = { id: id(prior.resource_id), status: String(prior.task_status),
        version: id(prior.note_version), updatedAt: String(prior.note_updated_at) }
      if (!(yield query('SELECT id FROM tasks WHERE id=? AND ' + range.sql, result.id, ...range.args)).length) throw unavailable()
      if (cmd.patch.project_id && !(yield query(
        "SELECT id FROM project_links WHERE kind='task' AND project_id=? AND resource_id=?", cmd.patch.project_id, String(result.id)
      )).length) throw new ConflictError('Task no longer linked', { details: { resourceId: result.id } })
      if (prior.task_result_note_id && (!agent || (yield* noteAvailable(id(prior.task_result_note_id), agent)))) {
        result.resultNoteId = id(prior.task_result_note_id)
      }
      return { result, replayed: true }
    }
  }
  const now = new Date().toISOString()
  const actor = agentId ? { created_by_kind: 'agent', created_by_id: String(agentId),
    created_by_name: String((yield query('SELECT name FROM agent_tokens WHERE id=?', agentId))[0].name) } : owner
  const [current] = target ? yield query(select + ' WHERE id=? AND ' + range.sql + lock, target, ...range.args) : []
  if (target && !current) throw unavailable()
  if (agentId && current && (cmd.action === 'update' || cmd.action === 'submit')) {
    yield* ensureNotQueueFenced(target!, current.queue_state)
  }
  const patch = current ? transition(cmd, current, now) : { ...cmd.patch }
  let bumpEpoch = false
  if (!current) {
    if (Number(patch.queue_enabled) === 1 && patch.assignee_kind !== 'agent') {
      patch.queue_enabled = 0
    }
    patch.queue_state = Number(patch.queue_enabled) === 1 ? 'queued' : 'idle'
  } else if (!agentId) {
    const nextAssigneeKind = String(patch.assignee_kind ?? current.assignee_kind)
    const nextAssigneeId = String(patch.assignee_id ?? current.assignee_id)
    const reassigned = nextAssigneeKind !== String(current.assignee_kind) || nextAssigneeId !== String(current.assignee_id)
    const nextQueueEnabled = 'queue_enabled' in patch ? Number(patch.queue_enabled) : Number(current.queue_enabled)
    const nextStatus = String(patch.status ?? current.status)
    const disabled = 'queue_enabled' in patch && nextQueueEnabled === 0 && Number(current.queue_enabled) === 1
    if (cmd.action === 'cancel') {
      if (yield* cancelActiveLease(target!, 'task_cancelled', now)) bumpEpoch = true
      patch.queue_state = 'idle'
    } else if (cmd.action === 'approve') {
      if (yield* cancelActiveLease(target!, 'task_approved', now)) bumpEpoch = true
      patch.queue_state = Number(current.queue_enabled) ? 'submitted' : 'idle'
    } else if (cmd.action === 'reject') {
      if (yield* cancelActiveLease(target!, 'task_rejected', now)) bumpEpoch = true
      patch.queue_state = Number(current.queue_enabled) ? 'queued' : 'idle'
    } else if (cmd.action === 'reopen') {
      if (yield* cancelActiveLease(target!, 'task_reopened', now)) bumpEpoch = true
      patch.queue_state = Number(current.queue_enabled) && nextAssigneeKind === 'agent' ? 'queued' : 'idle'
    } else if (reassigned) {
      if (yield* cancelActiveLease(target!, 'task_reassigned', now)) bumpEpoch = true
      patch.queue_state = nextQueueEnabled && nextAssigneeKind === 'agent' && (nextStatus === 'todo' || nextStatus === 'doing') ? 'queued' : 'idle'
    } else if (disabled) {
      if (yield* cancelActiveLease(target!, 'queue_disabled', now)) bumpEpoch = true
      patch.queue_state = 'idle'
    } else if ('queue_enabled' in patch && nextQueueEnabled === 1 && Number(current.queue_enabled) === 0 && (nextStatus === 'todo' || nextStatus === 'doing')) {
      patch.queue_state = 'queued'
    }
  }
  if (patch.assignee_kind === 'agent') {
    const [assignee] = yield query('SELECT id,name,scopes,expires_at,revoked_at FROM agent_tokens WHERE id=?' + lock, id(patch.assignee_id))
    if (!assignee || assignee.revoked_at != null || Number(assignee.expires_at) <= Date.now() ||
        !identity(assignee).scopes.includes('tasks:read')) throw new NotFoundError('Assignee unavailable')
    patch.assignee_name = String(assignee.name)
  } else if (patch.assignee_kind === 'owner') patch.assignee_name = 'owner'
  const note = patch.result_note_id ?? patch.source_id
  if (note && !(yield* noteAvailable(id(note), agent, pg ? ' FOR SHARE' : ''))) throw new NotFoundError('Note unavailable')
  let row: Row
  if (!target) {
    if (patch.project_id) {
      const [project] = yield query('SELECT version FROM projects WHERE id=? AND NOT archived' + lock, patch.project_id)
      if (!project) throw new NotFoundError('Project unavailable')
      if (Number(project.version) !== cmd.projectVersion) conflict('Project changed')
    }
    row = yield* insert(patch, actor, requestId, now)
    if (patch.project_id) {
      yield query("INSERT INTO project_links(project_id,kind,resource_id,created_at) VALUES (?,'task',?,?)",
        patch.project_id, String(row.id), now)
      yield query('UPDATE projects SET updated_at=? WHERE id=?', now, patch.project_id)
    }
    if (cmd.dependency) yield* edge({ ...cmd, target: id(row.id) }, row, now)
  } else {
    if (cmd.dependency) {
      yield* edge(cmd, current, now)
      if (cmd.action === 'add_dependency') {
        const [depRow] = yield query('SELECT status FROM tasks WHERE id=?', cmd.dependency)
        if (depRow && String(depRow.status) !== 'done') {
          if (yield* cancelActiveLease(target!, 'dependency_blocked', now)) {
            bumpEpoch = true
            patch.queue_state = 'idle'
          }
        }
      } else if (cmd.action === 'remove_dependency' && Number(current.queue_enabled) === 1 && String(current.queue_state) === 'idle' && (current.status === 'todo' || current.status === 'doing')) {
        const stillBlocked = yield query(
          "SELECT 1 FROM task_dependencies d JOIN tasks p ON p.id=d.depends_on_task_id WHERE d.task_id=? AND p.status<>'done' LIMIT 1",
          target!,
        )
        if (!stillBlocked.length) patch.queue_state = 'queued'
      }
    }
    patch.updated_at = now
    const dueDateChanged = 'due_date' in patch && (patch.due_date ?? null) !== (current.due_date ?? null)
    const curDueAt = current.due_at ? iso(current.due_at) : null
    const nextDueAt = 'due_at' in patch ? (patch.due_at ? iso(patch.due_at) : null) : curDueAt
    const dueAtChanged = 'due_at' in patch && nextDueAt !== curDueAt
    const deadlineBump = (dueDateChanged || dueAtChanged) ? ',deadline_revision=deadline_revision+1' : ''
    const epochBump = bumpEpoch ? ',queue_fencing_epoch=queue_fencing_epoch+1' : ''
    const [saved] = yield query('UPDATE tasks SET ' + Object.keys(patch).map(k => k + '=?').join(',') +
      ',version=version+1' + deadlineBump + epochBump + ' WHERE id=? AND version=? RETURNING *', ...Object.values(patch), target, id(current.version))
    if (!saved) conflict()
    row = saved
    yield* record(row, cmd.action, actor, String(current.status), requestId, now)
  }
  const result: Receipt = { id: id(row.id), version: id(row.version), status: String(row.status), updatedAt: iso(row.updated_at) }
  if (patch.result_note_id) result.resultNoteId = id(patch.result_note_id)
  yield query(`INSERT INTO agent_audit(agent_id,action,resource_id,occurred_at,status,request_id,key_hash,input_hash,
    note_version,note_updated_at,task_status,task_result_note_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    agentId ?? null, action, result.id, Date.now(), target ? 200 : 201, requestId, key?.keyHash ?? null, key?.inputHash ?? null,
    result.version, result.updatedAt, result.status, result.resultNoteId ?? null)
  return { result, replayed: false }
}

function* mutateNote(cmd: Command, pg: boolean): Steps<{ result: Receipt; replayed: boolean }> {
  const { agentId, key, requestId, target } = cmd
  const action = 'task_' + cmd.action
  const lock = pg ? ' FOR UPDATE' : ''
  if (pg) {
    if (!agentId) yield query("SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext('inbox:owner'))")
    yield query("SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext('task_dependencies'))")
  }
  const agent = yield* reader(agentId, lock)
  if (agent) authorize(agent, 'tasks:write')
  const range = taskRange(agent)
  if (key) {
    const [prior] = yield query('SELECT * FROM agent_audit WHERE key_hash=? AND agent_id ' +
      (agentId ? '=?' : 'IS NULL'), key.keyHash, ...(agentId ? [agentId] : []))
    if (prior) {
      if (prior.input_hash !== key.inputHash || prior.action !== action) conflict('Idempotency key reused')
      const result: Receipt = { id: id(prior.resource_id), status: String(prior.task_status),
        version: id(prior.note_version), updatedAt: String(prior.note_updated_at) }
      if (!(yield query('SELECT id FROM tasks WHERE id=? AND ' + range.sql, result.id, ...range.args)).length) throw unavailable()
      const [noteRow] = yield query(
        'SELECT id, reverts_note_id FROM task_progress_notes WHERE task_id=? AND task_version=?',
        result.id, result.version,
      )
      if (noteRow) {
        result.noteId = id(noteRow.id)
        if (noteRow.reverts_note_id != null) result.revertedNoteId = id(noteRow.reverts_note_id)
      }
      return { result, replayed: true }
    }
  }
  const [current] = yield query(select + ' WHERE id=? AND ' + range.sql + lock, target!, ...range.args)
  if (!current) throw unavailable()
  if (agentId) yield* ensureNotQueueFenced(target!, current.queue_state)
  if (current.status === 'done' || current.status === 'cancelled') {
    conflict('Cannot modify progress notes on a closed task')
  }
  if (cmd.version !== Number(current.version)) conflict()
  const now = new Date().toISOString()
  const actor = agentId ? { created_by_kind: 'agent', created_by_id: String(agentId),
    created_by_name: String((yield query('SELECT name FROM agent_tokens WHERE id=?', agentId))[0].name) } : owner

  let noteId: number
  let revertedNoteId: number | undefined
  let savedTask: Row

  if (cmd.action === 'note_add') {
    const bodyText = String(cmd.patch.body)
    const [updated] = yield query('UPDATE tasks SET updated_at=?, version=version+1 WHERE id=? AND version=? RETURNING *',
      now, target!, id(current.version))
    if (!updated) conflict()
    savedTask = updated
    const [inserted] = yield query(
      `INSERT INTO task_progress_notes(task_id,actor_kind,actor_id,actor_name,body,task_version,request_id,created_at)
       VALUES (?,?,?,?,?,?,?,?) RETURNING id`,
      target!, actor.created_by_kind, actor.created_by_id, actor.created_by_name, bodyText, id(savedTask.version), requestId, now,
    )
    noteId = id(inserted.id)
    yield* record(savedTask, 'note_add', actor, String(current.status), requestId, now, bodyText.slice(0, 120))
  } else {
    const targetNoteId = id(cmd.patch.note_id)
    const [targetNote] = yield query(
      'SELECT * FROM task_progress_notes WHERE id=? AND task_id=?' + lock,
      targetNoteId, target!,
    )
    if (!targetNote) throw new NotFoundError('Progress note unavailable')
    if (agentId && (targetNote.actor_kind !== 'agent' || targetNote.actor_id !== String(agentId))) {
      throw new ForbiddenError()
    }
    if (targetNote.reverts_note_id != null || targetNote.reverted_by_id != null) {
      conflict('Note already reverted or is a compensation record')
    }
    const [latest] = yield query(
      'SELECT id, task_version FROM task_progress_notes WHERE task_id=? AND reverts_note_id IS NULL AND reverted_by_id IS NULL ORDER BY id DESC LIMIT 1',
      target!,
    )
    if (!latest || id(latest.id) !== targetNoteId || Number(targetNote.task_version) !== Number(current.version)) {
      conflict('Cannot undo note after subsequent updates')
    }
    const [updated] = yield query('UPDATE tasks SET updated_at=?, version=version+1 WHERE id=? AND version=? RETURNING *',
      now, target!, id(current.version))
    if (!updated) conflict()
    savedTask = updated
    const [comp] = yield query(
      `INSERT INTO task_progress_notes(task_id,actor_kind,actor_id,actor_name,body,reverts_note_id,task_version,request_id,created_at)
       VALUES (?,?,?,?,?,?,?,?,?) RETURNING id`,
      target!, actor.created_by_kind, actor.created_by_id, actor.created_by_name, `Reverted note #${targetNoteId}`, targetNoteId, id(savedTask.version), requestId, now,
    )
    noteId = id(comp.id)
    revertedNoteId = targetNoteId
    yield query('UPDATE task_progress_notes SET reverted_by_id=? WHERE id=?', noteId, targetNoteId)
    yield* record(savedTask, 'note_undo', actor, String(current.status), requestId, now, `Reverted note #${targetNoteId}`)
  }

  const result: Receipt = {
    id: id(savedTask.id),
    version: id(savedTask.version),
    status: String(savedTask.status),
    updatedAt: iso(savedTask.updated_at),
    noteId,
    ...(revertedNoteId ? { revertedNoteId } : {}),
  }
  // 安全审计绝不存正文全文、原始幂等键或凭据。
  yield query(`INSERT INTO agent_audit(agent_id,action,resource_id,occurred_at,status,request_id,key_hash,input_hash,
    note_version,note_updated_at,task_status,task_result_note_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    agentId ?? null, action, result.id, Date.now(), cmd.action === 'note_add' ? 201 : 200, requestId, key?.keyHash ?? null, key?.inputHash ?? null,
    result.version, result.updatedAt, result.status, null)
  return { result, replayed: false }
}

// 只读判定：是否存在由收件箱收录转入且已交付（待验收/已完成）的任务。不返回标题或正文。
function* workflowComplete(): Steps<{ completed: boolean }> {
  const rows = yield query("SELECT id FROM tasks WHERE source_kind='inbox' AND status IN ('in_review','done') LIMIT 1")
  return { completed: rows.length > 0 }
}

// 同步驱动不可跨 await 持有事务。两个组合根执行相同的参数化语句序列。
function store(run: <T>(steps: Steps<T>, write: boolean) => Promise<T>, pg: boolean): TaskStore {
  return {
    workflowComplete: () => run(workflowComplete(), false),
    get: (target, agent) => run(get(target, agent), false),
    candidates: f => run(candidates(f, pg), false),
    list: f => run(list(f, pg), false),
    write: cmd => run(mutate(cmd, pg), true),
    addNote: cmd => run(mutateNote(cmd, pg), true),
    undoNote: cmd => run(mutateNote(cmd, pg), true),
  }
}

export function sqliteTasks(exec: (sql: string, args: Value[]) => Rows, transaction: <T>(fn: () => T) => T) {
  return store(async (steps, write) => {
    const run = () => {
      let step = steps.next()
      while (!step.done) step = steps.next(exec(step.value.sql, step.value.args))
      return step.value
    }
    return write ? transaction(run) : run()
  }, false)
}

export function pgTasks(uow: UnitOfWork & QueryExecutor) {
  return store((steps, write) => {
    const run = async () => {
      let step = steps.next()
      while (!step.done) {
        let i = 0
        step = steps.next((await uow.query(step.value.sql.replace(/\?/g, () => '$' + ++i), step.value.args)).rows)
      }
      return step.value
    }
    return write ? uow.withTransaction(run) : run()
  }, true)
}
