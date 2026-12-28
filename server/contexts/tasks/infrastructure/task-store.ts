import type { QueryExecutor, UnitOfWork } from '../../../shared/domain/unit-of-work.js'
import { NotFoundError, UnauthorizedError } from '../../../shared/domain/errors.js'
import { authorize, type Agent } from '../../identity/domain/agent.js'
import { identity, taskRange, visible } from '../../identity/infrastructure/agent-store.js'
import { calendar, conflict, id, transition, type Command, type Fields, type Receipt, type Row, type TaskStore } from '../domain/task.js'

type Value = string | number | null
type Statement = { sql: string; args: Value[] }
type Rows = readonly Row[]
type Steps<T> = Generator<Statement,T,Rows>
const query = (sql: string, ...args: Value[]): Statement => ({ sql, args })
const iso = (v: unknown) => new Date(v as string).toISOString()
const unavailable = () => new NotFoundError('Task unavailable')
const select = `SELECT tasks.*, EXISTS(SELECT 1 FROM task_dependencies d JOIN tasks p ON p.id=d.depends_on_task_id
  WHERE d.task_id=tasks.id AND p.status<>'done') AS blocked FROM tasks`

function present(row: Row, now: ReturnType<typeof calendar>, detail = false) {
  const dueAt = row.due_at ? iso(row.due_at) : null
  const active = row.status !== 'done' && row.status !== 'cancelled'
  return { id: id(row.id), title: row.title, priority: row.priority, status: row.status, version: row.version,
    dueDate: row.due_date, dueAt, blocked: !!row.blocked,
    overdue: active && (dueAt ? dueAt < now.now : !!row.due_date && String(row.due_date) < now.today),
    assigneeKind: row.assignee_kind, assigneeId: row.assignee_id, assigneeName: row.assignee_name,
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

function* list(filter: Parameters<TaskStore['list']>[0]): Steps<Row[]> {
  const range = taskRange(yield* reader(filter.agentId))
  const where = [range.sql]
  const args: Value[] = [...range.args]
  const add = (sql: string, ...values: Value[]) => { where.push(sql); args.push(...values) }
  const now = calendar(new Date())
  if (filter.cursor) add('id<?', filter.cursor)
  if (filter.status) add('status=?', filter.status)
  if (filter.assignee) add('assignee_id=?', filter.assignee)
  if (filter.view === 'today' || filter.view === 'overdue') {
    add("status NOT IN ('done','cancelled')")
    if (filter.view === 'today') add('(due_date=? OR (due_at>=? AND due_at<?))', now.today, now.start, now.end)
    else add('(due_date<? OR due_at<?)', now.today, now.now)
  } else if (filter.view !== 'all') add('status=?', filter.view)
  const rows = yield query(select + ' WHERE ' + where.join(' AND ') + ' ORDER BY id DESC LIMIT ?', ...args, filter.limit + 1)
  return rows.map(r => present(r, now))
}

function* get(target: number, agentId?: number): Steps<Row> {
  const agent = yield* reader(agentId)
  const range = taskRange(agent)
  const [row] = yield query(select + ' WHERE id=? AND ' + range.sql, target, ...range.args)
  if (!row) throw unavailable()
  const result: Row = present(row, calendar(new Date()), true)
  if (!agent || (row.source_kind === 'note' && (yield* noteAvailable(id(row.source_id), agent)))) {
    result.sourceKind = row.source_kind
    result.sourceId = row.source_id && id(row.source_id)
  }
  if (row.result_note_id) {
    const noteId = id(row.result_note_id)
    if (yield* noteAvailable(noteId, agent)) {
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

function* record(row: Row, action: string, actor: Fields, from: Value, requestId: string, now: string): Steps<void> {
  yield query(`INSERT INTO task_activities(task_id,actor_kind,actor_id,actor_name,action,from_status,to_status,
    task_version,request_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`, id(row.id), actor.created_by_kind, actor.created_by_id,
    actor.created_by_name, action, from, String(row.status), id(row.version), requestId, now)
}

function* insert(fields: Fields, actor: Fields, requestId: string, now: string): Steps<Row> {
  const data = { ...fields, ...actor, created_at: now, updated_at: now }
  const [row] = yield query('INSERT INTO tasks(' + Object.keys(data).join(',') + ') VALUES (' +
    Object.keys(data).map(() => '?').join(',') + ') RETURNING *', ...Object.values(data))
  yield* record(row, 'create', actor, null, requestId, now)
  return row
}

const owner = { created_by_kind: 'owner', created_by_id: 'owner', created_by_name: 'owner' }

export function* fromInbox(item: Row, description: string, requestId: string, now: string): Steps<Row> {
  return yield* insert({ title: String(item.title), priority: String(item.priority), description,
    source_kind: 'inbox', source_id: id(item.id), assignee_name: 'owner' }, owner, requestId, now)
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
  const patch = current ? transition(cmd, current, now) : { ...cmd.patch }
  if (patch.assignee_kind === 'agent') {
    const [assignee] = yield query('SELECT id,name,scopes,expires_at,revoked_at FROM agent_tokens WHERE id=?' + lock, id(patch.assignee_id))
    if (!assignee || assignee.revoked_at != null || Number(assignee.expires_at) <= Date.now() ||
        !identity(assignee).scopes.includes('tasks:read')) throw new NotFoundError('Assignee unavailable')
    patch.assignee_name = String(assignee.name)
  } else if (patch.assignee_kind === 'owner') patch.assignee_name = 'owner'
  const note = patch.result_note_id ?? patch.source_id
  if (note && !(yield* noteAvailable(id(note), agent, pg ? ' FOR SHARE' : ''))) throw new NotFoundError('Note unavailable')
  let row: Row
  if (!target) row = yield* insert(patch, actor, requestId, now)
  else {
    if (cmd.dependency) yield* edge(cmd, current, now)
    patch.updated_at = now
    const [saved] = yield query('UPDATE tasks SET ' + Object.keys(patch).map(k => k + '=?').join(',') +
      ',version=version+1 WHERE id=? AND version=? RETURNING *', ...Object.values(patch), target, id(current.version))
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

// 同步驱动不可跨 await 持有事务。两个组合根执行相同的参数化语句序列。
function store(run: <T>(steps: Steps<T>, write: boolean) => Promise<T>, pg: boolean): TaskStore {
  return { get: (target, agent) => run(get(target, agent), false), list: f => run(list(f), false),
    write: cmd => run(mutate(cmd, pg), true) }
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
