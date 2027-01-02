import type { QueryExecutor, UnitOfWork } from '../../../shared/domain/unit-of-work.js'
import { ForbiddenError, NotFoundError, UnauthorizedError } from '../../../shared/domain/errors.js'
import { redactSecrets } from '../../../secrets/crypto.js'
import { authorize, type Agent } from '../../identity/domain/agent.js'
import { identity, taskRange } from '../../identity/infrastructure/agent-store.js'
import { decodeTrace, workPrefix } from '../../queue/domain/work-trace.js'
import { deriveAttemptStage } from '../../../../shared/kettu.js'
import { activeAttemptColumns, attemptColumns, attemptJoins, presentExecution } from '../../tasks/infrastructure/task-execution.js'
import {
  conflict,
  positiveId,
  type CollabStore,
  type parseCreateProposal,
  type parsePageFilter,
  type Row,
} from '../domain/collab.js'

type Value = string | number | boolean | null
type Statement = { sql: string; args: Value[] }
type Rows = readonly Row[]
type Steps<T> = Generator<Statement, T, Rows>
const query = (sql: string, ...args: Value[]): Statement => ({ sql, args })
const iso = (v: unknown) => new Date(v as string).toISOString()

function parseEvidence(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? parsed : []
    } catch { return [] }
  }
  return []
}

function presentProposal(row: Row): Row {
  return {
    id: positiveId(row.id),
    taskId: row.task_id == null ? null : positiveId(row.task_id),
    projectId: row.project_id == null ? null : positiveId(row.project_id),
    actorKind: String(row.actor_kind),
    actorId: String(row.actor_id),
    actorName: String(row.actor_name ?? ''),
    actionType: String(row.action_type),
    riskLevel: String(row.risk_level),
    summary: redactSecrets(String(row.summary ?? '')),
    evidenceRefs: parseEvidence(row.evidence_refs).map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item
      const ref = item as Row
      return {
        ...ref,
        ...(ref.id !== undefined ? { id: redactSecrets(String(ref.id)) } : {}),
        ...(ref.label !== undefined ? { label: redactSecrets(String(ref.label)) } : {}),
      }
    }),
    status: String(row.status),
    version: Number(row.version),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  }
}

function* overview(): Steps<Row> {
  const now = Date.now()
  const tokenRows = yield query(
    'SELECT id,name,description,scopes,created_at,expires_at,revoked_at,last_used_at FROM agent_tokens ORDER BY id DESC LIMIT 50',
  )
  const activeTaskRows = yield query(
    `SELECT tasks.*, ${attemptColumns} FROM (
       SELECT id,title,status,priority,assignee_kind,assignee_id,updated_at,version,queue_state
       FROM tasks WHERE status IN ('todo','doing') ORDER BY updated_at DESC, id DESC LIMIT 100
     ) tasks ${attemptJoins} ORDER BY tasks.updated_at DESC, tasks.id DESC`,
  )
  // 活跃租约上限 100，与令牌（LIMIT 50）及活跃任务（LIMIT 100）保持同口径的汇总容量边界。
  const activeAttemptRows = yield query(
    `SELECT active_qa.task_id, t.title AS task_title, t.status, t.queue_state,
       active_qa.agent_id, active_qa.attempt_no, ${activeAttemptColumns}
     FROM queue_attempts active_qa
     JOIN tasks t ON t.id = active_qa.task_id
     WHERE active_qa.state IN ('leased','running')
     ORDER BY active_qa.last_heartbeat DESC, active_qa.id DESC LIMIT 100`,
  )
  const lastActRows = yield query(
    `SELECT actor_kind, actor_id, MAX(created_at) AS last_at
     FROM task_activities GROUP BY actor_kind, actor_id`,
  )
  const lastActivityByActor = new Map<string, string>()
  for (const r of lastActRows) {
    lastActivityByActor.set(`${r.actor_kind}:${r.actor_id}`, iso(r.last_at))
  }
  const activeLeasesByAgent = new Map<number, Row[]>()
  for (const r of activeAttemptRows) {
    const agentId = positiveId(r.agent_id)
    const leaseUntil = iso(r.active_lease_until)
    const leaseState = Date.parse(leaseUntil) <= now ? 'expired' : String(r.active_attempt_state)
    const list = activeLeasesByAgent.get(agentId) ?? []
    list.push({
      id: positiveId(r.active_attempt_id),
      taskId: positiveId(r.task_id),
      taskTitle: String(r.task_title ?? ''),
      attemptNo: Number(r.attempt_no),
      state: leaseState,
      ...presentExecution(r, now),
      leaseUntil,
      lastHeartbeat: iso(r.active_last_heartbeat),
    })
    activeLeasesByAgent.set(agentId, list)
  }

  const activeTask = (t: Row) => ({
    id: positiveId(t.id),
    title: String(t.title),
    status: String(t.status),
    priority: String(t.priority),
    version: Number(t.version),
    queueState: String(t.queue_state ?? 'idle'),
    ...presentExecution(t, now, true),
    updatedAt: iso(t.updated_at),
  })
  const agents = tokenRows.map(r => {
    const id = positiveId(r.id)
    const parsed = identity(r)
    const revoked = r.revoked_at != null
    const expired = !revoked && Number(r.expires_at) <= now
    const state = revoked ? 'revoked' : expired ? 'expired' : 'active'
    const tasks = activeTaskRows
      .filter(t => String(t.assignee_kind) === 'agent' && String(t.assignee_id) === String(id))
      .map(activeTask)
    return {
      id,
      name: String(r.name),
      state,
      scopes: parsed.scopes,
      lastUsedAt: r.last_used_at == null ? null : Number(r.last_used_at),
      lastActivityAt: lastActivityByActor.get(`agent:${id}`) ?? null,
      activeLeases: activeLeasesByAgent.get(id) ?? [],
      activeTasks: tasks,
    }
  })

  const unassignedTasks = activeTaskRows
    .filter(t => String(t.assignee_kind) === 'owner')
    .map(activeTask)

  // 2. 待我验收队列 (in_review)
  const reviewRows = yield query(
    `SELECT t.id,t.title,t.priority,t.version,t.assignee_kind,t.assignee_id,t.assignee_name,
            t.source_kind,t.source_id,t.result_note_id,t.delivery_summary,t.submitted_at,t.updated_at,
            n.archived AS note_archived, n.id AS note_exists
     FROM tasks t
     LEFT JOIN notes n ON n.id = t.result_note_id
     WHERE t.status = 'in_review'
     ORDER BY t.submitted_at DESC, t.id DESC LIMIT 50`,
  )
  const reviewQueue = reviewRows.map(r => {
    let resultNote: { status: 'none' | 'available' | 'archived' | 'unavailable'; id?: number; archived?: boolean } = { status: 'none' }
    if (r.result_note_id != null) {
      if (r.note_exists == null) {
        resultNote = { status: 'unavailable' }
      } else if (r.note_archived) {
        // 已归档成果仍保持原关联，可只读查看并显示归档状态，不等同于不可用/已删除。
        resultNote = { status: 'archived', id: positiveId(r.result_note_id), archived: true }
      } else {
        resultNote = { status: 'available', id: positiveId(r.result_note_id) }
      }
    }
    return {
      id: positiveId(r.id),
      title: String(r.title),
      priority: String(r.priority),
      version: Number(r.version),
      assigneeKind: String(r.assignee_kind),
      assigneeId: String(r.assignee_id),
      assigneeName: String(r.assignee_name ?? ''),
      sourceKind: r.source_kind ?? null,
      sourceId: r.source_id == null ? null : positiveId(r.source_id),
      deliverySummary: r.delivery_summary ? redactSecrets(String(r.delivery_summary)) : null,
      resultNote,
      submittedAt: r.submitted_at ? iso(r.submitted_at) : null,
      updatedAt: iso(r.updated_at),
    }
  })

  // 3. 上一次写入回执状态（严格脱敏，绝不含正文全文或原始幂等键）
  const auditRows = yield query(
    `SELECT a.id, a.agent_id, t.name AS agent_name, a.action, a.resource_id, a.occurred_at,
            a.status, a.request_id, a.note_version, a.note_updated_at, a.task_status,
            CASE WHEN a.key_hash IS NOT NULL THEN 1 ELSE 0 END AS has_receipt
     FROM agent_audit a
     LEFT JOIN agent_tokens t ON t.id = a.agent_id
     WHERE a.action IN ('note_create','note_update','attachment_upload','inbox_capture','task_create','task_update','task_submit','task_note_add','task_note_undo','proposal_create')
        OR a.status >= 400
     ORDER BY a.id DESC LIMIT 20`,
  )
  const receipts = auditRows.map(r => {
    const httpStatus = Number(r.status)
    const outcome = httpStatus >= 200 && httpStatus < 300
      ? 'committed'
      : httpStatus === 409
        ? 'conflict'
        : 'failed'
    return {
      id: positiveId(r.id),
      agentId: r.agent_id == null ? null : positiveId(r.agent_id),
      agentName: r.agent_id == null ? 'owner' : String(r.agent_name ?? `agent#${r.agent_id}`),
      action: String(r.action),
      resourceId: r.resource_id == null ? null : positiveId(r.resource_id),
      status: httpStatus,
      outcome,
      hasReceipt: Boolean(r.has_receipt),
      version: r.note_version == null ? null : Number(r.note_version),
      taskStatus: r.task_status == null ? null : String(r.task_status),
      requestId: String(r.request_id ?? ''),
      occurredAt: Number(r.occurred_at),
    }
  })

  const [propCount] = yield query("SELECT COUNT(*) AS cnt FROM agent_proposals WHERE status='open'")

  const issueRows = yield query(
    `SELECT qa.id, qa.task_id, qa.agent_id, qa.attempt_no, qa.state, qa.progress_summary,
            qa.external_run_id, qa.operation_id, qa.last_heartbeat, qa.lease_until,
            t.title AS task_title, t.status AS task_status, t.queue_state,
            a.name AS agent_name
     FROM queue_attempts qa
     JOIN tasks t ON t.id = qa.task_id
     LEFT JOIN agent_tokens a ON a.id = qa.agent_id
     WHERE qa.progress_summary LIKE ?
       AND qa.state IN ('leased','running','expired','failed','cancelled')
     ORDER BY qa.id DESC LIMIT 50`,
    workPrefix + '%',
  )
  const deliveryIssues: Row[] = []
  for (const r of issueRows) {
    const trace = decodeTrace(String(r.progress_summary ?? ''))
    if (!trace) continue
    const state = String(r.state)
    const lastHeartbeat = iso(r.last_heartbeat)
    const leaseUntil = iso(r.lease_until)
    const stage = deriveAttemptStage({ state, lastHeartbeat, leaseUntil, kettu: trace }, now)
    const isBlocked = Boolean(trace.deliveryStage && trace.deliveryError)
    const isUnconfirmed = (state === 'leased' || state === 'running')
      && (trace.status === 'delivered' || trace.status === 'completed')
      && (stage === 'delivered_unconfirmed' || stage === 'unknown')
    if (!isBlocked && !isUnconfirmed) continue
    deliveryIssues.push({
      attemptId: positiveId(r.id),
      taskId: positiveId(r.task_id),
      taskTitle: String(r.task_title ?? ''),
      taskStatus: String(r.task_status ?? ''),
      queueState: String(r.queue_state ?? ''),
      agentId: r.agent_id == null ? null : positiveId(r.agent_id),
      agentName: r.agent_id == null ? 'agent' : String(r.agent_name ?? `agent#${r.agent_id}`),
      attemptNo: Number(r.attempt_no),
      attemptState: state,
      externalRunId: r.external_run_id == null ? null : String(r.external_run_id),
      operationId: r.operation_id == null ? null : String(r.operation_id),
      kettuStatus: trace.status,
      deliveryStage: trace.deliveryStage ?? null,
      deliveryError: trace.deliveryError ?? null,
      deliveryFailedAt: trace.deliveryFailedAt ?? null,
      lastHeartbeat,
      leaseUntil,
      issueKind: isBlocked ? 'delivery_blocked' : 'delivered_unconfirmed',
    })
    if (deliveryIssues.length >= 20) break
  }

  return {
    agents,
    ownerActiveTasks: unassignedTasks,
    reviewQueue,
    receipts,
    deliveryIssues,
    openProposalCount: Number(propCount?.cnt ?? 0),
  }
}

function* listActivities(filter: ReturnType<typeof parsePageFilter>): Steps<{ items: Row[]; nextCursor: string | null }> {
  const where: string[] = []
  const args: Value[] = []
  if (filter.cursor) { where.push('a.id < ?'); args.push(filter.cursor) }
  if (filter.taskId) { where.push('a.task_id = ?'); args.push(filter.taskId) }
  if (filter.agentId) { where.push("a.actor_kind='agent' AND a.actor_id = ?"); args.push(String(filter.agentId)) }
  if (filter.status) { where.push('a.to_status = ?'); args.push(filter.status) }
  const rows = yield query(
    `SELECT a.*, t.title AS task_title, t.version AS current_task_version
     FROM task_activities a
     JOIN tasks t ON t.id = a.task_id
     ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
     ORDER BY a.id DESC LIMIT ?`,
    ...args,
    filter.limit + 1,
  )
  const slice = rows.slice(0, filter.limit)
  return {
    items: slice.map(r => ({
      id: positiveId(r.id),
      taskId: positiveId(r.task_id),
      taskTitle: String(r.task_title ?? ''),
      currentTaskVersion: Number(r.current_task_version),
      actorKind: String(r.actor_kind),
      actorId: String(r.actor_id),
      actorName: String(r.actor_name ?? ''),
      action: String(r.action),
      fromStatus: r.from_status == null ? null : String(r.from_status),
      toStatus: String(r.to_status),
      summary: redactSecrets(String(r.summary ?? '')),
      taskVersion: Number(r.task_version),
      requestId: String(r.request_id ?? ''),
      createdAt: iso(r.created_at),
    })),
    nextCursor: rows.length > filter.limit && slice.length ? String(slice.at(-1)!.id) : null,
  }
}

function* listAudit(filter: ReturnType<typeof parsePageFilter>): Steps<{ items: Row[]; nextCursor: string | null }> {
  const where: string[] = []
  const args: Value[] = []
  if (filter.cursor) { where.push('a.id < ?'); args.push(filter.cursor) }
  if (filter.agentId) { where.push('a.agent_id = ?'); args.push(filter.agentId) }
  if (filter.taskId) { where.push("a.resource_id = ? AND a.action LIKE 'task_%'"); args.push(filter.taskId) }
  if (filter.status) {
    const code = Number(filter.status)
    if (Number.isFinite(code)) { where.push('a.status = ?'); args.push(code) }
  }
  const rows = yield query(
    `SELECT a.id, a.agent_id, t.name AS agent_name, a.action, a.resource_id, a.occurred_at,
            a.status, a.request_id, a.note_version, a.task_status
     FROM agent_audit a
     LEFT JOIN agent_tokens t ON t.id = a.agent_id
     ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
     ORDER BY a.id DESC LIMIT ?`,
    ...args,
    filter.limit + 1,
  )
  const slice = rows.slice(0, filter.limit)
  return {
    items: slice.map(r => ({
      id: positiveId(r.id),
      agentId: r.agent_id == null ? null : positiveId(r.agent_id),
      agentName: r.agent_id == null ? 'owner' : String(r.agent_name ?? `agent#${r.agent_id}`),
      action: String(r.action),
      resourceId: r.resource_id == null ? null : positiveId(r.resource_id),
      status: Number(r.status),
      requestId: String(r.request_id ?? ''),
      version: r.note_version == null ? null : Number(r.note_version),
      taskStatus: r.task_status == null ? null : String(r.task_status),
      occurredAt: Number(r.occurred_at),
    })),
    nextCursor: rows.length > filter.limit && slice.length ? String(slice.at(-1)!.id) : null,
  }
}

function* listProposals(filter: ReturnType<typeof parsePageFilter>): Steps<{ items: Row[]; nextCursor: string | null }> {
  const where: string[] = []
  const args: Value[] = []
  if (filter.cursor) { where.push('id < ?'); args.push(filter.cursor) }
  if (filter.status) { where.push('status = ?'); args.push(filter.status) }
  if (filter.taskId) { where.push('task_id = ?'); args.push(filter.taskId) }
  if (filter.agentId) { where.push("actor_kind='agent' AND actor_id = ?"); args.push(String(filter.agentId)) }
  const rows = yield query(
    `SELECT * FROM agent_proposals ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`,
    ...args,
    filter.limit + 1,
  )
  const slice = rows.slice(0, filter.limit)
  return {
    items: slice.map(presentProposal),
    nextCursor: rows.length > filter.limit && slice.length ? String(slice.at(-1)!.id) : null,
  }
}

function* createProposal(
  data: ReturnType<typeof parseCreateProposal>,
  actorInfo: { agentId?: number; requestId: string },
  pg: boolean,
): Steps<Row> {
  let actorKind: 'owner' | 'agent' = 'owner'
  let actorId = 'owner'
  let actorName = 'owner'
  let agent: Agent | undefined

  if (actorInfo.agentId) {
    const [tok] = yield query('SELECT id,name,scopes,expires_at,revoked_at FROM agent_tokens WHERE id=?', actorInfo.agentId)
    if (!tok) throw new UnauthorizedError()
    agent = identity(tok)
    authorize(agent)
    if (!agent.scopes.some(s => s === 'tasks:read' || s === 'projects:read' || s === 'notes:read')) {
      throw new ForbiddenError()
    }
    actorKind = 'agent'
    actorId = String(agent.id)
    actorName = String(tok.name)
  }

  if (data.taskId != null) {
    if (agent) {
      authorize(agent, 'tasks:read')
      const range = taskRange(agent)
      const [t] = yield query('SELECT id FROM tasks WHERE id=? AND ' + range.sql, data.taskId, ...range.args)
      if (!t) throw new NotFoundError('Task unavailable')
    } else {
      const [t] = yield query('SELECT id FROM tasks WHERE id=?', data.taskId)
      if (!t) throw new NotFoundError('Task unavailable')
    }
  }

  if (data.projectId != null) {
    if (agent) {
      authorize(agent, 'projects:read')
      if (agent.projectIds !== '*' && !agent.projectIds.includes(data.projectId)) {
        throw new NotFoundError('Project unavailable')
      }
      const [p] = yield query('SELECT id FROM projects WHERE id=? AND NOT archived', data.projectId)
      if (!p) throw new NotFoundError('Project unavailable')
    } else {
      const [p] = yield query('SELECT id FROM projects WHERE id=?', data.projectId)
      if (!p) throw new NotFoundError('Project unavailable')
    }
  }

  const now = new Date().toISOString()
  const evidenceParam = JSON.stringify(data.evidenceRefs)
  const [inserted] = yield query(
    `INSERT INTO agent_proposals(task_id,project_id,actor_kind,actor_id,actor_name,action_type,risk_level,summary,evidence_refs,status,version,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?, 'open', 1, ?, ?) RETURNING *`,
    data.taskId,
    data.projectId,
    actorKind,
    actorId,
    actorName,
    data.actionType,
    data.riskLevel,
    data.summary,
    evidenceParam,
    now,
    now,
  )

  yield query(
    `INSERT INTO agent_audit(agent_id,action,resource_id,occurred_at,status,request_id,note_version,note_updated_at)
     VALUES (?,?,?,?,?,?,?,?)`,
    actorInfo.agentId ?? null,
    'proposal_create',
    positiveId(inserted.id),
    Date.now(),
    201,
    actorInfo.requestId,
    1,
    now,
  )

  return presentProposal(inserted)
}

function* decideProposal(id: number, version: number, status: 'acknowledged' | 'dismissed'): Steps<Row> {
  const [existing] = yield query('SELECT id,status,version FROM agent_proposals WHERE id=?', id)
  if (!existing) throw new NotFoundError('Proposal unavailable')
  if (Number(existing.version) !== version) conflict()
  if (String(existing.status) !== 'open') conflict('Proposal already resolved')
  const now = new Date().toISOString()
  const [updated] = yield query(
    'UPDATE agent_proposals SET status=?, version=version+1, updated_at=? WHERE id=? AND version=? AND status=? RETURNING *',
    status, now, id, version, 'open',
  )
  if (!updated) conflict()
  return presentProposal(updated)
}

function makeStore(run: <T>(steps: Steps<T>, write: boolean) => Promise<T>, pg: boolean): CollabStore {
  return {
    overview: () => run(overview(), false),
    activities: f => run(listActivities(f), false),
    audit: f => run(listAudit(f), false),
    listProposals: f => run(listProposals(f), false),
    createProposal: (data, actor) => run(createProposal(data, actor, pg), true),
    decideProposal: (id, version, status) => run(decideProposal(id, version, status), true),
  }
}

export function sqliteCollab(
  exec: (sql: string, args: Value[]) => Rows,
  transaction: <T>(fn: () => T) => T,
): CollabStore {
  return makeStore(async (steps, write) => {
    const run = () => {
      let step = steps.next()
      while (!step.done) {
        const args = step.value.args.map(a => typeof a === 'boolean' ? (a ? 1 : 0) : a)
        step = steps.next(exec(step.value.sql, args))
      }
      return step.value
    }
    return write ? transaction(run) : run()
  }, false)
}

export function pgCollab(uow: UnitOfWork & QueryExecutor): CollabStore {
  return makeStore((steps, write) => {
    const run = async () => {
      let step = steps.next()
      while (!step.done) {
        let i = 0
        const sql = step.value.sql.replace(/\?/g, () => '$' + ++i)
        step = steps.next((await uow.query(sql, step.value.args)).rows)
      }
      return step.value
    }
    return write ? uow.withTransaction(run) : run()
  }, true)
}
