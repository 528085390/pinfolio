import type { QueryExecutor, UnitOfWork } from '../../../shared/domain/unit-of-work.js'
import { ConflictError, ForbiddenError, NotFoundError, UnauthorizedError, ValidationError } from '../../../shared/domain/errors.js'
import { daysFrom, shanghaiDay } from '../../../../shared/expiry.js'
import { authorize, type Agent } from '../../identity/domain/agent.js'
import { identity, taskRange } from '../../identity/infrastructure/agent-store.js'
import { classifyTaskExecution } from '../../../../shared/kettu.js'
import { decodeTrace } from '../../queue/domain/work-trace.js'
import {
  assertHandlingTransition,
  cursorRebuildError,
  deriveDedupKey,
  positive,
  sanitizeSummary,
  type BackupRunInput,
  type EventListFilter,
  type EventStore,
  type HandlingStatus,
  type HostAlertRuleCreateInput,
  type HostAlertRuleUpdateInput,
  type HostMetricSampleInput,
  type PublishEventInput,
  type Row,
  type StartMode,
  type SubscriptionCreateInput,
  type SubscriptionUpdateInput,
} from '../domain/event.js'

type Value = string | number | boolean | null
type Statement = { sql: string; args: Value[] }
type Rows = readonly Row[]
export type Steps<T> = Generator<Statement, T, Rows>

export const q = (sql: string, ...args: Value[]): Statement => ({ sql, args })
export const iso = (v: unknown) => v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString()
const num = (v: unknown) => Number(v)
export const jsonObj = (v: unknown): Row => {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as Row
  if (typeof v === 'string') {
    try {
      const p = JSON.parse(v)
      if (p && typeof p === 'object' && !Array.isArray(p)) return p as Row
    } catch { /* ignore */ }
  }
  return {}
}
const jsonArr = (v: unknown): string[] => {
  if (Array.isArray(v)) return v.map(String)
  if (typeof v === 'string') {
    try {
      const p = JSON.parse(v)
      if (Array.isArray(p)) return p.map(String)
    } catch { /* ignore */ }
  }
  return []
}

function presentEvent(row: Row, detail = false): Row {
  const payload = jsonObj(row.payload_json)
  const item: Row = {
    id: num(row.id),
    publishSeq: num(row.publish_seq),
    type: String(row.type),
    source: String(row.source),
    sourceKey: String(row.source_key),
    resourceKind: String(row.resource_kind),
    resourceId: String(row.resource_id),
    occurredAt: iso(row.occurred_at),
    recordedAt: iso(row.recorded_at),
    severity: String(row.severity),
    schemaVersion: num(row.schema_version),
    summary: String(row.summary),
    payload,
    handling: {
      status: String(row.handling_status ?? 'new'),
      version: num(row.handling_version ?? 1),
      updatedByActor: String(row.handling_actor ?? 'system'),
      reason: String(row.handling_reason ?? ''),
      updatedAt: row.handling_updated_at ? iso(row.handling_updated_at) : iso(row.recorded_at),
    },
  }
  if (detail) {
    item.sourceRef = { kind: String(row.resource_kind), id: String(row.resource_id), ...payload }
  }
  return item
}

function presentSubscription(row: Row, state: { lastSeq: number; retentionFloorSeq: number }): Row {
  return {
    id: num(row.id),
    ownerType: String(row.owner_type),
    agentId: row.agent_id == null ? null : num(row.agent_id),
    name: String(row.name),
    sources: jsonArr(row.sources_json),
    types: jsonArr(row.types_json),
    severities: jsonArr(row.severities_json),
    filterVersion: num(row.filter_version),
    authzVersion: num(row.authz_version),
    startMode: String(row.start_mode),
    active: Boolean(row.active),
    ackedSeq: num(row.acked_seq ?? 0),
    deliveredSeq: num(row.delivered_seq ?? 0),
    checkpointFilterVersion: num(row.cp_filter_version ?? row.filter_version),
    checkpointAuthzVersion: num(row.cp_authz_version ?? row.authz_version),
    earliestSeq: state.retentionFloorSeq,
    latestSeq: state.lastSeq,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  }
}

function* loadAgent(agentId: number, scope: 'events:read' | 'events:ack', lock = ''): Steps<Agent & { authzVersion: number; name: string }> {
  const [row] = yield q('SELECT id,name,scopes,expires_at,revoked_at,authz_version FROM agent_tokens WHERE id=?' + lock, agentId)
  if (!row) throw new UnauthorizedError()
  const agent = identity(row)
  authorize(agent, 'events:read')
  if (scope === 'events:ack') authorize(agent, 'events:ack')
  return { ...agent, authzVersion: num(row.authz_version ?? 1), name: String(row.name) }
}

function* isEventVisible(row: Row, agent?: Agent): Steps<boolean> {
  if (!agent) return true
  const source = String(row.source)
  if (source === 'monitor') {
    return agent.scopes.includes('monitors:read')
  }
  if (source === 'asset') {
    return agent.scopes.includes('assets:read')
  }
  if (source === 'task') {
    if (!agent.scopes.includes('tasks:read')) return false
    const taskId = Number(row.resource_id)
    if (!Number.isSafeInteger(taskId) || taskId <= 0) return false
    const range = taskRange(agent)
    const found = yield q('SELECT id FROM tasks WHERE id=? AND ' + range.sql, taskId, ...range.args)
    return found.length > 0
  }
  return false
}

function matchesSubscription(row: Row, sources: string[], types: string[], severities: string[]): boolean {
  if (sources.length && !sources.includes(String(row.source))) return false
  if (types.length && !types.includes(String(row.type))) return false
  if (severities.length && !severities.includes(String(row.severity))) return false
  return true
}

function* readState(): Steps<{ lastSeq: number; retentionFloorSeq: number }> {
  const [row] = yield q('SELECT last_seq, retention_floor_seq FROM event_publish_state WHERE id=1')
  return { lastSeq: num(row?.last_seq ?? 0), retentionFloorSeq: num(row?.retention_floor_seq ?? 0) }
}

const EVENT_COLUMNS = `e.*,
  h.status AS handling_status, h.version AS handling_version,
  h.updated_by_actor AS handling_actor, h.reason AS handling_reason, h.updated_at AS handling_updated_at`
const EVENT_FROM = `FROM domain_events e
  LEFT JOIN event_handlings h ON h.event_id = e.id`
const EVENT_SELECT = `SELECT ${EVENT_COLUMNS} ${EVENT_FROM}`

// 只在事件中心读取实时状态，不改变发布、订阅和处置语义。筛选和返回值共用同一判定。
const RECOVERY = `CASE WHEN e.type IN ('task.queue.expired','task.queue.failed') THEN
  CASE WHEN t.status='done' THEN 'recovered'
       WHEN t.status IN ('todo','doing') THEN 'pending' END END`
function readSelect(pg: boolean) {
  // resource_id 也可能是主机名等非数字值。仅转换规范任务 ID，保留主键查找。
  const taskId = pg
    ? "CASE WHEN e.resource_id ~ '^[1-9][0-9]{0,15}$' THEN CAST(e.resource_id AS BIGINT) END"
    : 'CAST(e.resource_id AS INTEGER)'
  return `SELECT ${EVENT_COLUMNS}, t.status AS task_status, t.queue_state, ${RECOVERY} AS recovery,
    a.state AS attempt_state, a.lease_until, a.last_heartbeat, a.progress_summary
    ${EVENT_FROM}
    LEFT JOIN tasks t ON e.source='task' AND e.resource_kind='task' AND t.id=${taskId}
      AND CAST(t.id AS TEXT)=e.resource_id
    LEFT JOIN queue_attempts a ON a.task_id=t.id AND a.state IN ('leased','running')`
}

function presentRead(row: Row, detail = false): Row {
  if (row.source !== 'task') return presentEvent(row, detail)
  if (row.task_status == null) {
    // 逾期摘要、载荷和 sourceRef 可能含原任务标题或成果引用。
    const { attemptId, attemptNo } = jsonObj(row.payload_json)
    const safe = { ...row, summary: String(row.type), payload_json: { attemptId, attemptNo } }
    return { ...presentEvent(safe, detail), sourceTask: { available: false } }
  }
  const task = { status: String(row.task_status), queueState: String(row.queue_state) }
  const execution = classifyTaskExecution(task, row.attempt_state ? {
    state: String(row.attempt_state),
    leaseUntil: row.lease_until ? iso(row.lease_until) : null,
    lastHeartbeat: row.last_heartbeat ? iso(row.last_heartbeat) : null,
    kettu: decodeTrace(String(row.progress_summary ?? '')),
  } : null)
  return { ...presentEvent(row, detail), sourceTask: { available: true, ...task, ...execution, recovery: row.recovery } }
}

function* publishGen(input: PublishEventInput, pg: boolean): Steps<{ id: number; publishSeq: number; created: boolean }> {
  const existing = yield q('SELECT id, publish_seq FROM domain_events WHERE source_key=?', input.sourceKey)
  if (existing.length) {
    return { id: num(existing[0].id), publishSeq: num(existing[0].publish_seq), created: false }
  }
  const [seqRow] = yield q('UPDATE event_publish_state SET last_seq = last_seq + 1 WHERE id=1 RETURNING last_seq')
  const publishSeq = num(seqRow.last_seq)
  const now = input.recordedAt ?? new Date().toISOString()
  const payload = JSON.stringify(input.payload ?? {})
  const summary = sanitizeSummary(input.summary)
  const [inserted] = yield q(
    `INSERT INTO domain_events(publish_seq,type,source,source_key,resource_kind,resource_id,occurred_at,recorded_at,severity,schema_version,summary,payload_json)
     VALUES (?,?,?,?,?,?,?,?,?,1,?,${pg ? '?::jsonb' : '?'})
     ON CONFLICT(source_key) DO NOTHING RETURNING id, publish_seq`,
    publishSeq, input.type, input.source, input.sourceKey, input.resourceKind, input.resourceId,
    input.occurredAt, now, input.severity, summary, payload,
  )
  if (!inserted) {
    const [again] = yield q('SELECT id, publish_seq FROM domain_events WHERE source_key=?', input.sourceKey)
    return { id: num(again.id), publishSeq: num(again.publish_seq), created: false }
  }
  const eventId = num(inserted.id)
  yield q(
    `INSERT INTO event_handlings(event_id,status,version,updated_by_actor,reason,updated_at)
     VALUES (?,'new',1,'system','',?) ON CONFLICT(event_id) DO NOTHING`,
    eventId, now,
  )
  return { id: eventId, publishSeq: num(inserted.publish_seq), created: true }
}

function* listGen(filter: EventListFilter, pg: boolean): Steps<Row[]> {
  const agent = filter.agentId ? yield* loadAgent(filter.agentId, 'events:read') : undefined
  const where: string[] = ['1=1']
  const args: Value[] = []
  if (filter.source) { where.push('e.source=?'); args.push(filter.source) }
  if (filter.type) { where.push('e.type=?'); args.push(filter.type) }
  if (filter.severity) { where.push('e.severity=?'); args.push(filter.severity) }
  if (filter.handlingStatus) { where.push("COALESCE(h.status,'new')=?"); args.push(filter.handlingStatus) }
  if (filter.recovery === 'pending') where.push(`${RECOVERY}='pending'`)
  if (filter.recovery === 'recovered_unconfirmed') where.push(`${RECOVERY}='recovered' AND COALESCE(h.status,'new')='new'`)
  if (filter.from) { where.push('e.recorded_at>=?'); args.push(filter.from) }
  if (filter.to) { where.push('e.recorded_at<=?'); args.push(filter.to) }
  const take = filter.limit + 1
  if (!agent) {
    if (filter.cursor) { where.push('e.publish_seq<?'); args.push(filter.cursor) }
    const rows = yield q(readSelect(pg) + ' WHERE ' + where.join(' AND ') + ' ORDER BY e.publish_seq DESC LIMIT ?', ...args, take)
    return rows.map(r => presentRead(r))
  }
  // Agent 实时权限过滤：按 publish_seq 倒序分块扫描，绝不泄露不可见事件存在性
  const results: Row[] = []
  let before = filter.cursor
  for (;;) {
    const chunkWhere = [...where]
    const chunkArgs = [...args]
    if (before) { chunkWhere.push('e.publish_seq<?'); chunkArgs.push(before) }
    const chunk = yield q(readSelect(pg) + ' WHERE ' + chunkWhere.join(' AND ') + ' ORDER BY e.publish_seq DESC LIMIT 50', ...chunkArgs)
    if (!chunk.length) break
    for (const r of chunk) {
      if (yield* isEventVisible(r, agent)) {
        results.push(presentRead(r))
        if (results.length >= take) return results
      }
    }
    if (chunk.length < 50) break
    before = num(chunk.at(-1)!.publish_seq)
  }
  return results
}

function* getGen(id: number, pg: boolean, agentId?: number): Steps<Row> {
  const agent = agentId ? yield* loadAgent(agentId, 'events:read') : undefined
  const [row] = yield q(readSelect(pg) + ' WHERE e.id=?', id)
  if (!row || !(yield* isEventVisible(row, agent))) throw new NotFoundError('Event unavailable')
  const item = presentRead(row, true)
  if (row.task_status != null) {
    // 只关联同一可见任务，绝不转发后续事件的摘要、成果或执行上下文。
    const later = yield q(
      `SELECT id,type,payload_json FROM domain_events
       WHERE source='task' AND resource_kind='task' AND resource_id=? AND publish_seq>?
         AND type IN ('task.queue.claimed','task.queue.expired','task.queue.failed','task.queue.submitted')
       ORDER BY publish_seq DESC LIMIT 20`, String(row.resource_id), num(row.publish_seq),
    )
    item.laterEvents = later.map(r => {
      const { attemptId, attemptNo } = jsonObj(r.payload_json)
      return { id: num(r.id), type: r.type, attemptId, attemptNo }
    }).reverse()
  }
  const linkRows = yield q(
    `SELECT l.id AS link_id, l.task_id, l.dedup_key, l.created_by_actor, l.created_at,
       t.title, t.status, t.priority, t.version
     FROM event_task_links l JOIN tasks t ON t.id = l.task_id
     WHERE l.event_id=? ORDER BY l.id DESC`,
    id,
  )
  const linkedTasks: Row[] = []
  for (const lr of linkRows) {
    if (agent) {
      if (!agent.scopes.includes('tasks:read')) continue
      const range = taskRange(agent)
      const ok = yield q('SELECT id FROM tasks WHERE id=? AND ' + range.sql, num(lr.task_id), ...range.args)
      if (!ok.length) continue
    }
    linkedTasks.push({
      linkId: num(lr.link_id),
      taskId: num(lr.task_id),
      title: String(lr.title),
      status: String(lr.status),
      priority: String(lr.priority),
      version: num(lr.version),
      createdByActor: String(lr.created_by_actor),
      createdAt: iso(lr.created_at),
    })
  }
  item.linkedTasks = linkedTasks
  return item
}

function* handleGen(id: number, input: { version: number; status: HandlingStatus; reason: string }, actor: string, pg: boolean): Steps<Row> {
  const lock = pg ? ' FOR UPDATE' : ''
  const [ev] = yield q('SELECT id, recorded_at FROM domain_events WHERE id=?', id)
  if (!ev) throw new NotFoundError('Event unavailable')
  let [cur] = yield q('SELECT * FROM event_handlings WHERE event_id=?' + lock, id)
  const now = new Date().toISOString()
  if (!cur) {
    yield q(`INSERT INTO event_handlings(event_id,status,version,updated_by_actor,reason,updated_at)
      VALUES (?,'new',1,'system','',?) ON CONFLICT(event_id) DO NOTHING`, id, iso(ev.recorded_at))
    ;[cur] = yield q('SELECT * FROM event_handlings WHERE event_id=?' + lock, id)
  }
  if (num(cur.version) !== input.version) throw new ConflictError('Event handling changed. Refresh before continuing.')
  assertHandlingTransition(String(cur.status) as HandlingStatus, input.status, input.reason)
  const [updated] = yield q(
    `UPDATE event_handlings SET status=?, version=version+1, updated_by_actor=?, reason=?, updated_at=?
     WHERE event_id=? AND version=? RETURNING *`,
    input.status, actor, input.reason, now, id, input.version,
  )
  if (!updated) throw new ConflictError('Event handling changed. Refresh before continuing.')
  return {
    eventId: id,
    status: String(updated.status),
    version: num(updated.version),
    updatedByActor: String(updated.updated_by_actor),
    reason: String(updated.reason),
    updatedAt: iso(updated.updated_at),
  }
}

export function* convertToTaskGen(
  eventId: number,
  input: {
    title?: string
    description?: string
    priority: 'low' | 'normal' | 'high'
    dueDate?: string | null
    dueAt?: string | null
    assigneeKind: 'owner' | 'agent'
    assigneeId: string
    projectId?: number | null
  },
  actor: { agentId?: number; requestId: string; keyHash?: string; inputHash?: string },
  pg: boolean,
): Steps<{ task: { id: number } & Row; link: Row; deduplicated: boolean; replayed: boolean }> {
  const lock = pg ? ' FOR UPDATE' : ''
  const agent = actor.agentId ? yield* loadAgent(actor.agentId, 'events:read', lock) : undefined
  if (agent) authorize(agent, 'tasks:write')

  const [ev] = yield q(readSelect(pg) + ' WHERE e.id=?', eventId)
  if (!ev || !(yield* isEventVisible(ev, agent))) throw new NotFoundError('Event unavailable')

  if (input.projectId) {
    const [proj] = yield q('SELECT id FROM projects WHERE id=? AND NOT archived', input.projectId)
    if (!proj) throw new NotFoundError('Project unavailable')
    if (agent) {
      if (!agent.scopes.includes('projects:read')) throw new NotFoundError('Project unavailable')
      if (agent.projectIds !== '*' && !agent.projectIds.includes(input.projectId)) {
        throw new NotFoundError('Project unavailable')
      }
    }
  }

  // 先检查幂等回执（必须在校验事件、项目和任务实时权限之后返回，零信息泄露）
  if (actor.keyHash) {
    const [prior] = yield q(
      'SELECT * FROM agent_audit WHERE key_hash=? AND agent_id ' + (actor.agentId ? '=?' : 'IS NULL'),
      actor.keyHash, ...(actor.agentId ? [actor.agentId] : []),
    )
    if (prior) {
      if (prior.input_hash !== actor.inputHash || prior.action !== 'event_convert_task') {
        throw new ConflictError('Idempotency key reused')
      }
      const taskId = num(prior.resource_id)
      if (agent) {
        const range = taskRange(agent)
        const allowed = yield q('SELECT id FROM tasks WHERE id=? AND ' + range.sql, taskId, ...range.args)
        if (!allowed.length) throw new NotFoundError('Task unavailable')
      }
      const [taskRow] = yield q('SELECT * FROM tasks WHERE id=?', taskId)
      const [linkRow] = yield q('SELECT * FROM event_task_links WHERE event_id=? AND task_id=?', eventId, taskId)
      if (!taskRow || !linkRow) throw new NotFoundError('Task unavailable')
      return {
        task: { id: num(taskRow.id), title: String(taskRow.title), status: String(taskRow.status), version: num(taskRow.version), updatedAt: iso(taskRow.updated_at) },
        link: { id: num(linkRow.id), eventId, taskId, dedupKey: String(linkRow.dedup_key), createdByActor: String(linkRow.created_by_actor), createdAt: iso(linkRow.created_at) },
        deduplicated: true,
        replayed: true,
      }
    }
  }

  const dedupKey = deriveDedupKey(eventId, actor.agentId, input.projectId)
  // 并发串行：PG 用事务级咨询锁保护同一 dedupKey
  if (pg) {
    yield q("SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext(?))", dedupKey)
  }

  const [existingLink] = yield q('SELECT * FROM event_task_links WHERE dedup_key=?', dedupKey)
  if (existingLink) {
    const taskId = num(existingLink.task_id)
    const [taskRow] = yield q('SELECT * FROM tasks WHERE id=?', taskId)
    if (taskRow) {
      return {
        task: { id: num(taskRow.id), title: String(taskRow.title), status: String(taskRow.status), version: num(taskRow.version), updatedAt: iso(taskRow.updated_at) },
        link: { id: num(existingLink.id), eventId, taskId, dedupKey: String(existingLink.dedup_key), createdByActor: String(existingLink.created_by_actor), createdAt: iso(existingLink.created_at) },
        deduplicated: true,
        replayed: false,
      }
    }
  }

  const now = new Date().toISOString()
  const summary = presentRead(ev).summary
  const title = input.title ?? sanitizeSummary(summary, 200)
  const description = input.description ?? `Source event #${eventId} (${ev.type}): ${summary}`
  const actorKind = agent ? 'agent' : 'owner'
  const actorId = agent ? String(agent.id) : 'owner'
  const actorName = agent ? agent.name : 'owner'
  const actorLabel = agent ? `agent:${agent.id}` : 'owner'
  const assigneeKind = agent ? 'agent' : input.assigneeKind
  const assigneeId = agent ? String(agent.id) : input.assigneeId
  let assigneeName = 'owner'
  if (assigneeKind === 'agent') {
    const [assignee] = yield q('SELECT id,name,scopes,expires_at,revoked_at FROM agent_tokens WHERE id=?', Number(assigneeId))
    if (!assignee || assignee.revoked_at != null || Number(assignee.expires_at) <= Date.now() || !identity(assignee).scopes.includes('tasks:read')) {
      throw new NotFoundError('Assignee unavailable')
    }
    assigneeName = String(assignee.name)
  }

  const [taskRow] = yield q(
    `INSERT INTO tasks(title,description,status,priority,due_date,due_at,assignee_kind,assignee_id,assignee_name,
       created_by_kind,created_by_id,created_by_name,source_kind,source_id,project_id,version,created_at,updated_at)
     VALUES (?,?,'todo',?,?,?,?,?,?,?,?,?,'event',?,?,1,?,?) RETURNING *`,
    title, description, input.priority, input.dueDate ?? null, input.dueAt ?? null,
    assigneeKind, assigneeId, assigneeName, actorKind, actorId, actorName,
    eventId, input.projectId ?? null, now, now,
  )
  const taskId = num(taskRow.id)
  yield q(
    `INSERT INTO task_activities(task_id,actor_kind,actor_id,actor_name,action,from_status,to_status,summary,task_version,request_id,created_at)
     VALUES (?,?,?,?, 'create', NULL, 'todo', ?, 1, ?, ?)`,
    taskId, actorKind, actorId, actorName, `From event #${eventId}`, actor.requestId, now,
  )
  const [linkRow] = yield q(
    `INSERT INTO event_task_links(event_id,task_id,dedup_key,created_by_actor,created_at)
     VALUES (?,?,?,?,?) RETURNING *`,
    eventId, taskId, dedupKey, actorLabel, now,
  )
  if (actor.keyHash) {
    yield q(
      `INSERT INTO agent_audit(agent_id,action,resource_id,occurred_at,status,request_id,key_hash,input_hash,note_version,note_updated_at,task_status,task_result_note_id)
       VALUES (?,'event_convert_task',?,?,201,?,?,?,?,?,'todo',NULL)`,
      actor.agentId ?? null, taskId, Date.now(), actor.requestId, actor.keyHash, actor.inputHash ?? null, 1, now,
    )
  }
  return {
    task: { id: taskId, title: String(taskRow.title), status: String(taskRow.status), version: num(taskRow.version), updatedAt: iso(taskRow.updated_at) },
    link: { id: num(linkRow.id), eventId, taskId, dedupKey, createdByActor: actorLabel, createdAt: iso(linkRow.created_at) },
    deduplicated: false,
    replayed: false,
  }
}

function resolveStartSeq(mode: StartMode, fromSeq: number | undefined, state: { lastSeq: number; retentionFloorSeq: number }): number {
  if (mode === 'now') return state.lastSeq
  if (mode === 'earliest') return state.retentionFloorSeq
  if (fromSeq === undefined || fromSeq < state.retentionFloorSeq) {
    throw new ValidationError('fromSeq is below retention_floor_seq', {
      details: { earliestSeq: state.retentionFloorSeq, latestSeq: state.lastSeq },
    })
  }
  return Math.min(fromSeq, state.lastSeq)
}

const SUB_SELECT = `SELECT s.*, c.acked_seq, c.delivered_seq,
  c.filter_version AS cp_filter_version, c.authz_version AS cp_authz_version
  FROM event_subscriptions s
  LEFT JOIN event_checkpoints c ON c.subscription_id = s.id`

function* createSubGen(agentId: number, input: SubscriptionCreateInput, pg: boolean): Steps<Row> {
  const agent = yield* loadAgent(agentId, 'events:read')
  const state = yield* readState()
  const startSeq = resolveStartSeq(input.startMode, input.fromSeq, state)
  const now = new Date().toISOString()
  const [sub] = yield q(
    `INSERT INTO event_subscriptions(owner_type,agent_id,name,sources_json,types_json,severities_json,filter_version,authz_version,start_mode,active,created_at,updated_at)
     VALUES ('agent',?,?,${pg ? '?::jsonb,?::jsonb,?::jsonb' : '?,?,?'},1,?,?,${pg ? 'TRUE' : '1'},?,?) RETURNING *`,
    agentId, input.name, JSON.stringify(input.sources), JSON.stringify(input.types), JSON.stringify(input.severities),
    agent.authzVersion, input.startMode, now, now,
  )
  const subId = num(sub.id)
  yield q(
    `INSERT INTO event_checkpoints(subscription_id,acked_seq,delivered_seq,filter_version,authz_version,updated_at)
     VALUES (?,?,?,1,?,?)`,
    subId, startSeq, startSeq, agent.authzVersion, now,
  )
  return presentSubscription({ ...sub, acked_seq: startSeq, delivered_seq: startSeq, cp_filter_version: 1, cp_authz_version: agent.authzVersion }, state)
}

function* listSubsGen(agentId: number): Steps<Row> {
  yield* loadAgent(agentId, 'events:read')
  const state = yield* readState()
  const rows = yield q(SUB_SELECT + ' WHERE s.agent_id=? ORDER BY s.id DESC', agentId)
  return { items: rows.map(r => presentSubscription(r, state)), nextCursor: null }
}

function* updateSubGen(agentId: number, id: number, input: SubscriptionUpdateInput, pg: boolean): Steps<Row> {
  yield* loadAgent(agentId, 'events:read')
  const [cur] = yield q(SUB_SELECT + ' WHERE s.id=? AND s.agent_id=?', id, agentId)
  if (!cur) throw new NotFoundError('Subscription unavailable')
  const filterChanged = 'sources' in input || 'types' in input || 'severities' in input
  const now = new Date().toISOString()
  const nextName = input.name ?? String(cur.name)
  const nextSources = JSON.stringify(input.sources ?? jsonArr(cur.sources_json))
  const nextTypes = JSON.stringify(input.types ?? jsonArr(cur.types_json))
  const nextSevs = JSON.stringify(input.severities ?? jsonArr(cur.severities_json))
  const nextActive = input.active !== undefined ? (pg ? input.active : (input.active ? 1 : 0)) : (pg ? Boolean(cur.active) : (cur.active ? 1 : 0))
  const [updated] = yield q(
    `UPDATE event_subscriptions
     SET name=?, sources_json=${pg ? '?::jsonb' : '?'}, types_json=${pg ? '?::jsonb' : '?'}, severities_json=${pg ? '?::jsonb' : '?'},
         active=?, filter_version=filter_version+?, updated_at=?
     WHERE id=? AND agent_id=? RETURNING *`,
    nextName, nextSources, nextTypes, nextSevs, nextActive, filterChanged ? 1 : 0, now, id, agentId,
  )
  const state = yield* readState()
  return presentSubscription({
    ...updated,
    acked_seq: cur.acked_seq,
    delivered_seq: cur.delivered_seq,
    cp_filter_version: cur.cp_filter_version,
    cp_authz_version: cur.cp_authz_version,
  }, state)
}

function* deleteSubGen(agentId: number, id: number): Steps<boolean> {
  yield* loadAgent(agentId, 'events:read')
  const rows = yield q('DELETE FROM event_subscriptions WHERE id=? AND agent_id=? RETURNING id', id, agentId)
  if (!rows.length) throw new NotFoundError('Subscription unavailable')
  return true
}

function* resetSubGen(agentId: number, id: number, input: { startMode: StartMode; fromSeq?: number }): Steps<Row> {
  const agent = yield* loadAgent(agentId, 'events:read')
  const [cur] = yield q(SUB_SELECT + ' WHERE s.id=? AND s.agent_id=?', id, agentId)
  if (!cur) throw new NotFoundError('Subscription unavailable')
  const state = yield* readState()
  const targetSeq = resolveStartSeq(input.startMode, input.fromSeq, state)
  const now = new Date().toISOString()
  yield q(
    'UPDATE event_subscriptions SET start_mode=?, authz_version=?, updated_at=? WHERE id=? AND agent_id=?',
    input.startMode, agent.authzVersion, now, id, agentId,
  )
  yield q(
    `UPDATE event_checkpoints
     SET acked_seq=?, delivered_seq=?, filter_version=?, authz_version=?, updated_at=?
     WHERE subscription_id=?`,
    targetSeq, targetSeq, num(cur.filter_version), agent.authzVersion, now, id,
  )
  const [after] = yield q(SUB_SELECT + ' WHERE s.id=? AND s.agent_id=?', id, agentId)
  return presentSubscription(after, state)
}

function checkCursorHealth(sub: Row, agentAuthzVersion: number, state: { lastSeq: number; retentionFloorSeq: number }) {
  const ackedSeq = num(sub.acked_seq ?? 0)
  const cpFilter = num(sub.cp_filter_version ?? sub.filter_version)
  const cpAuthz = num(sub.cp_authz_version ?? sub.authz_version)
  if (cpFilter !== num(sub.filter_version)) {
    throw cursorRebuildError('filter_changed', state.retentionFloorSeq, state.lastSeq)
  }
  if (cpAuthz !== agentAuthzVersion) {
    throw cursorRebuildError('authz_changed', state.retentionFloorSeq, state.lastSeq)
  }
  if (ackedSeq < state.retentionFloorSeq) {
    throw cursorRebuildError('retention_expired', state.retentionFloorSeq, state.lastSeq)
  }
}

function* pullSubGen(agentId: number, id: number, opts: { limit: number; afterSeq?: number }, pg: boolean): Steps<Row> {
  const agent = yield* loadAgent(agentId, 'events:read')
  const [sub] = yield q(SUB_SELECT + ' WHERE s.id=? AND s.agent_id=?', id, agentId)
  if (!sub) throw new NotFoundError('Subscription unavailable')
  const lock = pg ? ' FOR UPDATE' : ''
  const [cp] = yield q('SELECT acked_seq, delivered_seq, filter_version, authz_version FROM event_checkpoints WHERE subscription_id=?' + lock, id)
  const state = yield* readState()
  const merged = cp ? {
    ...sub,
    acked_seq: cp.acked_seq,
    delivered_seq: cp.delivered_seq,
    cp_filter_version: cp.filter_version,
    cp_authz_version: cp.authz_version,
  } : sub
  checkCursorHealth(merged, agent.authzVersion, state)

  const ackedSeq = num(merged.acked_seq ?? 0)
  let deliveredSeq = num(merged.delivered_seq ?? 0)
  const maxAllowedAfter = Math.max(ackedSeq, deliveredSeq)
  if (opts.afterSeq !== undefined && opts.afterSeq > maxAllowedAfter) {
    throw new ValidationError('afterSeq cannot exceed delivered_seq', {
      details: { deliveredSeq, requestedAfterSeq: opts.afterSeq },
    })
  }
  const sources = jsonArr(sub.sources_json)
  const types = jsonArr(sub.types_json)
  const severities = jsonArr(sub.severities_json)
  let cursorSeq = Math.max(ackedSeq, opts.afterSeq ?? 0)
  const items: Row[] = []
  let maxScanned = deliveredSeq

  for (;;) {
    const chunk = yield q(
      EVENT_SELECT + ' WHERE e.publish_seq > ? ORDER BY e.publish_seq ASC LIMIT 50',
      cursorSeq,
    )
    if (!chunk.length) break
    for (const r of chunk) {
      const seq = num(r.publish_seq)
      cursorSeq = seq
      if (seq > maxScanned) maxScanned = seq
      if (!matchesSubscription(r, sources, types, severities)) continue
      if (!(yield* isEventVisible(r, agent))) continue
      items.push(presentEvent(r))
      if (items.length >= opts.limit) break
    }
    if (items.length >= opts.limit || chunk.length < 50) break
  }

  if (maxScanned > deliveredSeq) {
    yield q(
      `UPDATE event_checkpoints SET delivered_seq = CASE WHEN delivered_seq < ? THEN ? ELSE delivered_seq END, updated_at=?
       WHERE subscription_id=?`,
      maxScanned, maxScanned, new Date().toISOString(), id,
    )
    deliveredSeq = maxScanned
  }
  const hasMore = items.length === opts.limit && cursorSeq < state.lastSeq
  return {
    items,
    nextCursor: hasMore && items.length ? String(items.at(-1)!.publishSeq) : null,
    ackedSeq,
    deliveredSeq,
    earliestSeq: state.retentionFloorSeq,
    latestSeq: state.lastSeq,
  }
}

function* ackSubGen(agentId: number, id: number, seq: number, pg: boolean): Steps<Row> {
  const agent = yield* loadAgent(agentId, 'events:ack')
  const lock = pg ? ' FOR UPDATE' : ''
  const [sub] = yield q(SUB_SELECT + ' WHERE s.id=? AND s.agent_id=?', id, agentId)
  if (!sub) throw new NotFoundError('Subscription unavailable')
  const state = yield* readState()
  checkCursorHealth(sub, agent.authzVersion, state)
  const [cp] = yield q('SELECT acked_seq, delivered_seq FROM event_checkpoints WHERE subscription_id=?' + lock, id)
  const deliveredSeq = num(cp?.delivered_seq ?? 0)
  const ackedSeq = num(cp?.acked_seq ?? 0)
  if (seq > deliveredSeq) {
    throw new ConflictError('Cannot ACK beyond delivered_seq', {
      code: 'ACK_OUT_OF_RANGE',
      includeCode: true,
      details: { deliveredSeq, requestedSeq: seq },
    })
  }
  const nextAcked = Math.max(ackedSeq, seq)
  yield q('UPDATE event_checkpoints SET acked_seq=?, updated_at=? WHERE subscription_id=?',
    nextAcked, new Date().toISOString(), id)
  return {
    subscriptionId: id,
    ackedSeq: nextAcked,
    deliveredSeq,
    earliestSeq: state.retentionFloorSeq,
    latestSeq: state.lastSeq,
  }
}

function* scanOverdueTasksGen(nowIso: string | undefined, pg: boolean): Steps<{ scanned: number; created: number }> {
  const now = nowIso ? new Date(nowIso) : new Date()
  const today = shanghaiDay(now)
  const nowStr = now.toISOString()
  const rows = yield q(
    `SELECT id, title, priority, due_date, due_at, deadline_revision, updated_at
     FROM tasks
     WHERE status NOT IN ('done','cancelled')
       AND (due_date IS NOT NULL OR due_at IS NOT NULL)`,
  )
  let created = 0
  for (const r of rows) {
    const dueAt = r.due_at ? iso(r.due_at) : null
    const dueDate = r.due_date ? String(r.due_date) : null
    const isOverdue = dueAt ? dueAt < nowStr : (dueDate != null && dueDate < today)
    if (!isOverdue) continue
    const taskId = num(r.id)
    const rev = num(r.deadline_revision ?? 1)
    const occurredAt = dueAt ?? new Date(Date.parse(dueDate! + 'T00:00:00+08:00') + 86_400_000).toISOString()
    const sourceKey = `task:overdue:${taskId}:r${rev}:overdue`
    const res = yield* publishGen({
      type: 'task.overdue',
      source: 'task',
      sourceKey,
      resourceKind: 'task',
      resourceId: String(taskId),
      occurredAt,
      recordedAt: nowStr,
      severity: r.priority === 'high' ? 'critical' : 'warning',
      summary: `Task overdue: ${String(r.title)}`,
      payload: {
        taskId,
        deadlineRevision: rev,
        dueDate,
        dueAt,
        title: sanitizeSummary(r.title, 120),
      },
    }, pg)
    if (res.created) created++
  }
  return { scanned: rows.length, created }
}

function* listSourceEventsForTaskGen(taskId: number, agentId?: number): Steps<Row[]> {
  const agent = agentId ? yield* loadAgent(agentId, 'events:read') : undefined
  const rows = yield q(
    `SELECT e.id, e.publish_seq, e.type, e.source, e.resource_kind, e.resource_id, e.severity, e.summary, e.occurred_at, e.recorded_at, l.created_at AS linked_at
     FROM event_task_links l JOIN domain_events e ON e.id = l.event_id
     WHERE l.task_id=? ORDER BY l.id DESC`,
    taskId,
  )
  const out: Row[] = []
  for (const r of rows) {
    if (agent && !(yield* isEventVisible(r, agent))) continue
    out.push({
      id: num(r.id),
      publishSeq: num(r.publish_seq),
      type: String(r.type),
      source: String(r.source),
      resourceKind: String(r.resource_kind),
      resourceId: String(r.resource_id),
      severity: String(r.severity),
      summary: String(r.summary),
      occurredAt: iso(r.occurred_at),
      recordedAt: iso(r.recorded_at),
      linkedAt: iso(r.linked_at),
    })
  }
  return out
}

function* scanAssetExpiryGen(nowIsoStr: string | undefined, pg: boolean): Steps<{ scanned: number; created: number }> {
  const now = nowIsoStr ? new Date(nowIsoStr) : new Date()
  const nowStr = now.toISOString()
  const today = shanghaiDay(now)
  const rows = yield q(
    `SELECT id, name, kind, status, expires_at, deadline_revision
     FROM assets
     WHERE expires_at IS NOT NULL AND expires_at <> '' AND status NOT IN ('retired','archived')`,
  )
  let created = 0
  for (const r of rows) {
    const expiresAt = String(r.expires_at ?? '').trim()
    if (!expiresAt) continue
    const days = daysFrom(expiresAt, today)
    if (days === null || days > 30) continue
    const assetId = num(r.id)
    const rev = num(r.deadline_revision ?? 1)
    let type: string
    let threshold: string
    let severity: 'info' | 'warning' | 'critical'
    let summary: string
    if (days < 0) {
      type = 'asset.expired'
      threshold = 'expired'
      severity = 'critical'
      summary = `Asset expired: ${String(r.name)} (${expiresAt})`
    } else if (days <= 7) {
      type = 'asset.expiring'
      threshold = '7d'
      severity = 'warning'
      summary = `Asset expiring in ${days}d: ${String(r.name)} (${expiresAt})`
    } else {
      type = 'asset.expiring'
      threshold = '30d'
      severity = 'info'
      summary = `Asset expiring in ${days}d: ${String(r.name)} (${expiresAt})`
    }
    const sourceKey = `asset:expiry:${assetId}:r${rev}:${threshold}`
    const res = yield* publishGen({
      type,
      source: 'asset',
      sourceKey,
      resourceKind: 'asset',
      resourceId: String(assetId),
      occurredAt: `${expiresAt}T00:00:00.000Z`,
      recordedAt: nowStr,
      severity,
      summary,
      payload: {
        assetId,
        deadlineRevision: rev,
        expiresAt,
        threshold,
        daysLeft: days,
        name: sanitizeSummary(r.name, 120),
      },
    }, pg)
    if (res.created) created++
  }
  return { scanned: rows.length, created }
}

function* emitBackupFailedForRun(runRow: Row, pg: boolean): Steps<boolean> {
  const runKey = String(runRow.run_key)
  const runId = num(runRow.id)
  const occurredAt = runRow.finished_at ? iso(runRow.finished_at) : iso(runRow.started_at)
  const errSummary = sanitizeSummary(runRow.error_summary || 'backup failed', 200)
  const trigger = String(runRow.trigger)
  const res = yield* publishGen({
    type: 'backup.failed',
    source: 'backup',
    sourceKey: `backup:run:${runKey}:failed`,
    resourceKind: 'backup',
    resourceId: runKey,
    occurredAt,
    recordedAt: new Date().toISOString(),
    severity: 'critical',
    summary: `Backup failed (${trigger}): ${errSummary}`,
    payload: {
      runId,
      runKey,
      trigger,
      errorSummary: errSummary,
    },
  }, pg)
  yield q('UPDATE backup_runs SET event_emitted=? WHERE id=?', pg ? true : 1, runId)
  return res.created
}

function* recordBackupRunGen(input: BackupRunInput, pg: boolean): Steps<{ id: number; runKey: string; status: string; eventCreated: boolean }> {
  const nowStr = new Date().toISOString()
  const startedAt = input.startedAt ?? nowStr
  const finishedAt = input.status === 'running' ? null : (input.finishedAt ?? nowStr)
  const errSummary = input.errorSummary ? sanitizeSummary(input.errorSummary, 240) : ''
  const archiveName = input.archiveName ? sanitizeSummary(input.archiveName, 160) : ''
  const [existing] = yield q('SELECT * FROM backup_runs WHERE run_key=?', input.runKey)
  let runRow: Row
  if (!existing) {
    const [ins] = yield q(
      `INSERT INTO backup_runs(run_key,trigger,status,started_at,finished_at,error_summary,archive_name,event_emitted)
       VALUES (?,?,?,?,?,?,?,?) RETURNING *`,
      input.runKey, input.trigger, input.status, startedAt, finishedAt, errSummary, archiveName, pg ? false : 0,
    )
    runRow = ins
  } else {
    const [upd] = yield q(
      `UPDATE backup_runs
       SET status=?, finished_at=?, error_summary=?, archive_name=?
       WHERE run_key=? RETURNING *`,
      input.status, finishedAt, errSummary, archiveName, input.runKey,
    )
    runRow = upd
  }
  let eventCreated = false
  if (String(runRow.status) === 'failed' && !Boolean(runRow.event_emitted)) {
    eventCreated = yield* emitBackupFailedForRun(runRow, pg)
  }
  return { id: num(runRow.id), runKey: String(runRow.run_key), status: String(runRow.status), eventCreated }
}

function* reconcileBackupFailuresGen(pg: boolean): Steps<{ scanned: number; created: number }> {
  const rows = yield q(
    `SELECT * FROM backup_runs WHERE status='failed' AND event_emitted=? ORDER BY id ASC LIMIT 200`,
    pg ? false : 0,
  )
  let created = 0
  for (const r of rows) {
    if (yield* emitBackupFailedForRun(r, pg)) created++
  }
  return { scanned: rows.length, created }
}

function presentHostAlertRule(row: Row): Row {
  return {
    id: num(row.id),
    hostId: String(row.host_id),
    metric: String(row.metric),
    operator: String(row.operator),
    threshold: Number(row.threshold),
    recoverThreshold: Number(row.recover_threshold),
    consecutiveSamples: num(row.consecutive_samples),
    severity: String(row.severity),
    enabled: Boolean(row.enabled),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  }
}

function* listHostAlertRulesGen(): Steps<Row[]> {
  const rows = yield q('SELECT * FROM host_alert_rules ORDER BY id DESC')
  return rows.map(presentHostAlertRule)
}

function* createHostAlertRuleGen(input: HostAlertRuleCreateInput, pg: boolean): Steps<Row> {
  const nowStr = new Date().toISOString()
  const [row] = yield q(
    `INSERT INTO host_alert_rules(host_id,metric,operator,threshold,recover_threshold,consecutive_samples,severity,enabled,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?) RETURNING *`,
    input.hostId, input.metric, input.operator, input.threshold, input.recoverThreshold,
    input.consecutiveSamples, input.severity, pg ? input.enabled : Number(input.enabled), nowStr, nowStr,
  )
  return presentHostAlertRule(row)
}

function* updateHostAlertRuleGen(id: number, input: HostAlertRuleUpdateInput, pg: boolean): Steps<Row> {
  const [cur] = yield q('SELECT * FROM host_alert_rules WHERE id=?', id)
  if (!cur) throw new NotFoundError('Host alert rule unavailable')
  const hostId = input.hostId ?? String(cur.host_id)
  const metric = input.metric ?? String(cur.metric)
  const operator = input.operator ?? String(cur.operator)
  const threshold = input.threshold ?? Number(cur.threshold)
  const recoverThreshold = input.recoverThreshold ?? Number(cur.recover_threshold)
  if (recoverThreshold > threshold) throw new ValidationError('recoverThreshold must be <= threshold')
  const consecutiveSamples = input.consecutiveSamples ?? num(cur.consecutive_samples)
  const severity = input.severity ?? String(cur.severity)
  const enabled = input.enabled ?? Boolean(cur.enabled)
  const nowStr = new Date().toISOString()
  const [row] = yield q(
    `UPDATE host_alert_rules
     SET host_id=?, metric=?, operator=?, threshold=?, recover_threshold=?, consecutive_samples=?, severity=?, enabled=?, updated_at=?
     WHERE id=? RETURNING *`,
    hostId, metric, operator, threshold, recoverThreshold, consecutiveSamples, severity,
    pg ? enabled : Number(enabled), nowStr, id,
  )
  return presentHostAlertRule(row)
}

function* deleteHostAlertRuleGen(id: number): Steps<boolean> {
  const rows = yield q('DELETE FROM host_alert_rules WHERE id=? RETURNING id', id)
  return rows.length > 0
}

function isBreached(value: number, operator: string, threshold: number): boolean {
  return operator === 'gt' ? value > threshold : value >= threshold
}

function* evaluateHostSampleGen(
  hostId: string,
  sample: HostMetricSampleInput,
  observedAt: string | undefined,
  pg: boolean,
): Steps<{ evaluated: number; opened: number; closed: number }> {
  const nowStr = observedAt ?? new Date().toISOString()
  const rules = yield q(
    `SELECT * FROM host_alert_rules WHERE enabled=? AND (host_id=? OR host_id='*') ORDER BY id ASC`,
    pg ? true : 1, hostId,
  )
  let evaluated = 0
  let opened = 0
  let closed = 0
  for (const rule of rules) {
    const metric = String(rule.metric) as keyof HostMetricSampleInput
    const rawVal = sample[metric]
    if (typeof rawVal !== 'number' || !Number.isFinite(rawVal)) continue
    evaluated++
    const ruleId = num(rule.id)
    const threshold = Number(rule.threshold)
    const recoverThreshold = Number(rule.recover_threshold)
    const operator = String(rule.operator)
    const required = num(rule.consecutive_samples)
    const severity = String(rule.severity) as 'warning' | 'critical'

    const [openEp] = yield q(
      `SELECT * FROM host_alert_episodes WHERE rule_id=? AND host_id=? AND status='open' LIMIT 1`,
      ruleId, hostId,
    )
    const [latestEp] = yield q(
      `SELECT * FROM host_alert_episodes WHERE rule_id=? AND host_id=? ORDER BY id DESC LIMIT 1`,
      ruleId, hostId,
    )

    if (isBreached(rawVal, operator, threshold)) {
      if (openEp) {
        yield q(
          `UPDATE host_alert_episodes SET last_value=?, breach_streak=breach_streak+1, updated_at=? WHERE id=?`,
          rawVal, nowStr, num(openEp.id),
        )
        continue
      }
      // 尚未打开 episode：检查是否需要累积连续超标计数
      const prevStreak = latestEp && String(latestEp.status) === 'closed' && !latestEp.closed_at
        ? num(latestEp.breach_streak)
        : 0
      const nextStreak = prevStreak + 1
      if (nextStreak < required) {
        if (latestEp && String(latestEp.status) === 'closed' && !latestEp.closed_at) {
          yield q(
            `UPDATE host_alert_episodes SET breach_streak=?, last_value=?, updated_at=? WHERE id=?`,
            nextStreak, rawVal, nowStr, num(latestEp.id),
          )
        } else {
          yield q(
            `INSERT INTO host_alert_episodes(rule_id,host_id,status,breach_streak,opened_at,closed_at,last_value,updated_at)
             VALUES (?,?, 'closed', ?, ?, NULL, ?, ?)`,
            ruleId, hostId, nextStreak, nowStr, rawVal, nowStr,
          )
        }
        continue
      }
      let epId: number
      if (latestEp && String(latestEp.status) === 'closed' && !latestEp.closed_at) {
        const [upd] = yield q(
          `UPDATE host_alert_episodes SET status='open', breach_streak=?, opened_at=?, last_value=?, updated_at=? WHERE id=? RETURNING id`,
          nextStreak, nowStr, rawVal, nowStr, num(latestEp.id),
        )
        epId = num(upd.id)
      } else {
        const [ins] = yield q(
          `INSERT INTO host_alert_episodes(rule_id,host_id,status,breach_streak,opened_at,closed_at,last_value,updated_at)
           VALUES (?,?,'open',?,?,NULL,?,?) RETURNING id`,
          ruleId, hostId, nextStreak, nowStr, rawVal, nowStr,
        )
        epId = num(ins.id)
      }
      const res = yield* publishGen({
        type: 'host.metric.alert.opened',
        source: 'host',
        sourceKey: `host:alert:r${ruleId}:${hostId}:ep${epId}:opened`,
        resourceKind: 'host',
        resourceId: hostId,
        occurredAt: nowStr,
        recordedAt: nowStr,
        severity,
        summary: `Host alert opened: ${hostId} ${metric}=${rawVal.toFixed(1)}% (${operator === 'gt' ? '>' : '>='} ${threshold}%)`,
        payload: {
          ruleId,
          episodeId: epId,
          hostId,
          metric,
          operator,
          threshold,
          recoverThreshold,
          value: rawVal,
        },
      }, pg)
      if (res.created) opened++
    } else if (openEp && rawVal <= recoverThreshold) {
      const epId = num(openEp.id)
      yield q(
        `UPDATE host_alert_episodes SET status='closed', closed_at=?, last_value=?, updated_at=? WHERE id=?`,
        nowStr, rawVal, nowStr, epId,
      )
      const res = yield* publishGen({
        type: 'host.metric.alert.closed',
        source: 'host',
        sourceKey: `host:alert:r${ruleId}:${hostId}:ep${epId}:closed`,
        resourceKind: 'host',
        resourceId: hostId,
        occurredAt: nowStr,
        recordedAt: nowStr,
        severity: 'info',
        summary: `Host alert closed: ${hostId} ${metric}=${rawVal.toFixed(1)}% (<= ${recoverThreshold}%)`,
        payload: {
          ruleId,
          episodeId: epId,
          hostId,
          metric,
          operator,
          threshold,
          recoverThreshold,
          value: rawVal,
        },
      }, pg)
      if (res.created) closed++
    } else if (latestEp && String(latestEp.status) === 'closed' && !latestEp.closed_at && rawVal <= recoverThreshold) {
      // 未满连续次数即恢复：重置 pending breach streak
      yield q(
        `UPDATE host_alert_episodes SET breach_streak=0, last_value=?, closed_at=?, updated_at=? WHERE id=?`,
        rawVal, nowStr, nowStr, num(latestEp.id),
      )
    }
  }
  return { evaluated, opened, closed }
}

function makeStore(run: <T>(steps: Steps<T>, write: boolean) => Promise<T>, pg: boolean): EventStore {
  return {
    list: f => run(listGen(f, pg), false),
    get: (id, agentId) => run(getGen(id, pg, agentId), false),
    handle: (id, input, actor) => run(handleGen(id, input, actor, pg), true),
    convertToTask: (eventId, input, actor) => run(convertToTaskGen(eventId, input, actor, pg), true),
    createSubscription: (agentId, input) => run(createSubGen(agentId, input, pg), true),
    listSubscriptions: agentId => run(listSubsGen(agentId), false),
    updateSubscription: (agentId, id, input) => run(updateSubGen(agentId, id, input, pg), true),
    deleteSubscription: (agentId, id) => run(deleteSubGen(agentId, id), true),
    resetSubscription: (agentId, id, input) => run(resetSubGen(agentId, id, input), true),
    pullSubscription: (agentId, id, opts) => run(pullSubGen(agentId, id, opts, pg), true),
    ackSubscription: (agentId, id, seq) => run(ackSubGen(agentId, id, seq, pg), true),
    publish: input => run(publishGen(input, pg), true),
    scanOverdueTasks: nowIso => run(scanOverdueTasksGen(nowIso, pg), true),
    scanAssetExpiry: nowIso => run(scanAssetExpiryGen(nowIso, pg), true),
    recordBackupRun: input => run(recordBackupRunGen(input, pg), true),
    reconcileBackupFailures: () => run(reconcileBackupFailuresGen(pg), true),
    listHostAlertRules: () => run(listHostAlertRulesGen(), false),
    createHostAlertRule: input => run(createHostAlertRuleGen(input, pg), true),
    updateHostAlertRule: (id, input) => run(updateHostAlertRuleGen(id, input, pg), true),
    deleteHostAlertRule: id => run(deleteHostAlertRuleGen(id), true),
    evaluateHostSample: (hostId, sample, observedAt) => run(evaluateHostSampleGen(hostId, sample, observedAt, pg), true),
    listSourceEventsForTask: (taskId, agentId) => run(listSourceEventsForTaskGen(taskId, agentId), false),
  }
}

export function sqliteEvents(exec: (sql: string, args: Value[]) => Rows, transaction: <T>(fn: () => T) => T): EventStore {
  return makeStore(sqliteRunner(exec, transaction), false)
}

export type Runner = <T>(steps: Steps<T>, write: boolean) => Promise<T>

export function sqliteRunner(exec: (sql: string, args: Value[]) => Rows, transaction: <T>(fn: () => T) => T): Runner {
  return async (steps, write) => {
    const run = () => {
      let step = steps.next()
      while (!step.done) step = steps.next(exec(step.value.sql, step.value.args))
      return step.value
    }
    return write ? transaction(run) : run()
  }
}

export function pgEvents(uow: UnitOfWork & QueryExecutor): EventStore {
  return makeStore(pgRunner(uow), true)
}

export function pgRunner(uow: UnitOfWork & QueryExecutor): Runner {
  return (steps, write) => {
    const run = async () => {
      let step = steps.next()
      while (!step.done) {
        let i = 0
        step = steps.next((await uow.query(step.value.sql.replace(/\?/g, () => '$' + ++i), step.value.args)).rows)
      }
      return step.value
    }
    return write ? uow.withTransaction(run) : run()
  }
}

/**
 * 供监控故障投影等事务内同步调用的 SQLite 事件发布器（绝不开启新事务，与调用方原子提交）。
 */
export function publishEventInSqliteTx(
  exec: (sql: string, args: Value[]) => Rows,
  input: PublishEventInput,
): { id: number; publishSeq: number; created: boolean } {
  const steps = publishGen(input, false)
  let step = steps.next()
  while (!step.done) step = steps.next(exec(step.value.sql, step.value.args))
  return step.value
}

/**
 * 供监控故障投影等事务内调用的 PG 事件发布器（复用调用方 tx，绝不开启新事务）。
 */
export async function publishEventInPgTx(
  tx: QueryExecutor,
  input: PublishEventInput,
): Promise<{ id: number; publishSeq: number; created: boolean }> {
  const steps = publishGen(input, true)
  let step = steps.next()
  while (!step.done) {
    let i = 0
    step = steps.next((await tx.query(step.value.sql.replace(/\?/g, () => '$' + ++i), step.value.args)).rows)
  }
  return step.value
}

export { positive }
