import { decodeTrace, nextProgress, workPrefix } from '../domain/work-trace.js'
import { timingSafeEqual } from 'node:crypto'
import type { QueryExecutor, UnitOfWork } from '../../../shared/domain/unit-of-work.js'
import { ForbiddenError, NotFoundError, UnauthorizedError } from '../../../shared/domain/errors.js'
import { authorize, type Agent } from '../../identity/domain/agent.js'
import { identity, taskRange, visible } from '../../identity/infrastructure/agent-store.js'
import {
  canAutoRetry,
  isAttemptActive,
  positive,
  queueConflict,
  type ClaimCommand,
  type FailCommand,
  type HeartbeatCommand,
  type OwnerActionCommand,
  type QueueCursor,
  type QueueEvent,
  type QueueStore,
  type Row,
  type SubmitCommand,
} from '../domain/queue.js'

type Value = string | number | boolean | null
type Statement = { sql: string; args: Value[] }
type Rows = readonly Row[]
type Steps<T> = Generator<Statement, T, Rows>

const q = (sql: string, ...args: Value[]): Statement => ({ sql, args })
const iso = (v: unknown) => v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString()
const num = (v: unknown) => Number(v)
const jsonObj = (v: unknown): Row => {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as Row
  if (typeof v === 'string') {
    try {
      const p = JSON.parse(v)
      if (p && typeof p === 'object' && !Array.isArray(p)) return p as Row
    } catch { /* ignore */ }
  }
  return {}
}

function hashesEqual(a: string, b: string): boolean {
  if (a.length !== 64 || b.length !== 64 || !/^[0-9a-f]{64}$/i.test(a) || !/^[0-9a-f]{64}$/i.test(b)) {
    return false
  }
  return timingSafeEqual(Buffer.from(a.toLowerCase(), 'hex'), Buffer.from(b.toLowerCase(), 'hex'))
}

const BLOCKED_EXPR = `EXISTS(SELECT 1 FROM task_dependencies d JOIN tasks p ON p.id=d.depends_on_task_id
  WHERE d.task_id=tasks.id AND p.status<>'done')`

function* dbNowIso(pg: boolean): Steps<string> {
  const [row] = yield q(pg ? 'SELECT NOW() AS now' : "SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now') AS now")
  return iso(row.now)
}

function* loadAgent(agentId: number, scope: 'queue:claim' | 'queue:report' | 'either', lock = ''): Steps<Agent & { name: string }> {
  const [row] = yield q('SELECT id,name,scopes,expires_at,revoked_at FROM agent_tokens WHERE id=?' + lock, agentId)
  if (!row) throw new UnauthorizedError()
  const agent = identity(row)
  authorize(agent, 'tasks:read')
  authorize(agent, 'tasks:write')
  if (scope === 'either') {
    if (!agent.scopes.includes('queue:claim') && !agent.scopes.includes('queue:report')) {
      throw new ForbiddenError()
    }
  } else {
    authorize(agent, scope)
  }
  return { ...agent, name: String(row.name) }
}

function* noteAvailable(noteId: number, agent?: Agent, lock = ''): Steps<boolean> {
  if (agent && !agent.scopes.includes('notes:read')) return false
  const range = agent ? visible(agent) : { sql: 'TRUE', args: [] }
  return !!(yield q('SELECT id FROM notes WHERE id=? AND NOT archived AND ' + range.sql + lock, noteId, ...range.args)).length
}

function* recordActivity(
  taskId: number,
  actor: { kind: string; id: string; name: string },
  action: string,
  fromStatus: string | null,
  toStatus: string,
  taskVersion: number,
  requestId: string,
  now: string,
  summary = '',
): Steps<void> {
  yield q(
    `INSERT INTO task_activities(task_id,actor_kind,actor_id,actor_name,action,from_status,to_status,
      summary,task_version,request_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    taskId, actor.kind, actor.id, actor.name, action, fromStatus, toStatus,
    summary.slice(0, 160), taskVersion, requestId, now,
  )
}

function* recordAudit(
  agentId: number,
  action: string,
  resourceId: number,
  status: number,
  requestId: string,
  taskStatus: string | null,
  taskVersion: number | null,
  updatedAt: string | null,
): Steps<void> {
  yield q(
    `INSERT INTO agent_audit(agent_id,action,resource_id,occurred_at,status,request_id,
      note_version,note_updated_at,task_status) VALUES (?,?,?,?,?,?,?,?,?)`,
    agentId, action, resourceId, Date.now(), status, requestId, taskVersion, updatedAt, taskStatus,
  )
}

function presentAttempt(row: Row, includeAgent = true): Row {
  const progress = String(row.progress_summary ?? '')
  const kettu = decodeTrace(progress)
  return {
    id: positive(row.id),
    taskId: positive(row.task_id),
    ...(includeAgent ? { agentId: positive(row.agent_id) } : {}),
    workerIdOpaque: String(row.worker_id_opaque),
    attemptNo: num(row.attempt_no),
    fencingEpoch: num(row.fencing_epoch),
    leaseUntil: iso(row.lease_until),
    lastHeartbeat: iso(row.last_heartbeat),
    checkpointRef: row.checkpoint_ref == null ? null : String(row.checkpoint_ref),
    externalRunId: row.external_run_id == null ? null : String(row.external_run_id),
    progressSummary: kettu ? 'Kettu ' + kettu.status : progress.startsWith(workPrefix) ? '' : progress,
    ...(kettu ? { kettu } : {}),
    operationId: row.operation_id == null ? null : String(row.operation_id),
    state: String(row.state),
    version: num(row.version),
    failureCode: row.failure_code == null ? null : String(row.failure_code),
    retryClass: row.retry_class == null ? null : String(row.retry_class),
    releaseReason: row.release_reason == null ? null : String(row.release_reason),
    createdAt: iso(row.created_at),
    finishedAt: row.finished_at == null ? null : iso(row.finished_at),
  }
}

function* checkReceipt(agentId: number, keyHash: string, inputHash: string, action: string, agent: Agent): Steps<Row | null> {
  const [prior] = yield q(
    'SELECT action, input_hash, resource_id, attempt_id, receipt_json FROM queue_receipts WHERE agent_id=? AND key_hash=?',
    agentId, keyHash,
  )
  if (!prior) return null
  if (String(prior.input_hash) !== inputHash || String(prior.action) !== action) {
    queueConflict('Idempotency key reused', 'idempotency_conflict')
  }
  const range = taskRange(agent)
  const visibleTask = yield q('SELECT id FROM tasks WHERE id=? AND ' + range.sql, positive(prior.resource_id), ...range.args)
  if (!visibleTask.length) throw new NotFoundError('Task unavailable')
  const receipt = jsonObj(prior.receipt_json)
  return { ...receipt, replayed: true }
}

function* saveReceipt(
  agentId: number,
  keyHash: string,
  inputHash: string,
  action: string,
  taskId: number,
  attemptId: number,
  receipt: Row,
  now: string,
  pg: boolean,
): Steps<void> {
  // 绝不在持久化回执中保存明文 leaseProof。
  const safeReceipt = { ...receipt }
  delete safeReceipt.leaseProof
  yield q(
    `INSERT INTO queue_receipts(agent_id,key_hash,input_hash,action,resource_id,attempt_id,receipt_json,created_at)
     VALUES (?,?,?,?,?,?,${pg ? '?::jsonb' : '?'},?)`,
    agentId, keyHash, inputHash, action, taskId, attemptId, JSON.stringify(safeReceipt), now,
  )
}

function deadlineMsExpr(pg: boolean): string {
  const deadline = pg
    ? `CAST(EXTRACT(EPOCH FROM COALESCE(due_at, (due_date || 'T15:59:59.999Z')::timestamptz)) * 1000 AS BIGINT)`
    : `CAST(ROUND(unixepoch(COALESCE(due_at, due_date || 'T15:59:59.999Z'), 'subsec') * 1000) AS INTEGER)`
  return `COALESCE(${deadline}, 8640000000000000)`
}

function* availableGen(agentId: number, filter: { limit: number; cursor?: QueueCursor }, pg: boolean): Steps<{ items: Row[]; nextCursor: string | null }> {
  yield* loadAgent(agentId, 'queue:claim')
  const deadlineMs = deadlineMsExpr(pg)
  const where = [
    'queue_enabled = 1',
    "assignee_kind = 'agent'",
    'assignee_id = ?',
    "status IN ('todo','doing')",
    "queue_state = 'queued'",
    `NOT (${BLOCKED_EXPR})`,
    "NOT EXISTS (SELECT 1 FROM queue_attempts qa WHERE qa.task_id = tasks.id AND qa.state IN ('leased','running'))",
  ]
  const args: Value[] = [String(agentId)]
  const after = filter.cursor
    ? 'WHERE (urgency > ? OR (urgency = ? AND deadline_ms > ?) OR (urgency = ? AND deadline_ms = ? AND id < ?))'
    : ''
  if (filter.cursor) {
    const { rank, deadline: dl, id: cid } = filter.cursor
    args.push(rank, rank, dl, rank, dl, cid)
  }
  const rows = yield q(
    `WITH eligible AS (
       SELECT id, title, priority, status, version, due_date, due_at,
         queue_policy, queue_max_attempts, queue_lease_ttl_s, queue_auto_retry, queue_fencing_epoch, queue_state,
         updated_at,
         CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END AS urgency,
         ${deadlineMs} AS deadline_ms
       FROM tasks WHERE ${where.join(' AND ')}
     )
     SELECT * FROM eligible ${after}
     ORDER BY urgency ASC, deadline_ms ASC, id DESC
     LIMIT ?`,
    ...args, filter.limit + 1,
  )
  const slice = rows.slice(0, filter.limit)
  const last = slice[slice.length - 1]
  return {
    items: slice.map(r => ({
      id: positive(r.id),
      title: String(r.title),
      priority: String(r.priority),
      status: String(r.status),
      version: num(r.version),
      dueDate: r.due_date ?? null,
      dueAt: r.due_at ? iso(r.due_at) : null,
      queuePolicy: String(r.queue_policy),
      queueMaxAttempts: num(r.queue_max_attempts),
      queueLeaseTtlS: num(r.queue_lease_ttl_s),
      queueAutoRetry: Boolean(r.queue_auto_retry),
      queueFencingEpoch: num(r.queue_fencing_epoch),
      queueState: String(r.queue_state),
      updatedAt: iso(r.updated_at),
    })),
    nextCursor: rows.length > filter.limit && last
      ? `${num(last.urgency)}_${num(last.deadline_ms)}_${positive(last.id)}`
      : null,
  }
}

function* getAttemptGen(attemptId: number, agentId: number): Steps<Row> {
  const agent = yield* loadAgent(agentId, 'either')
  const [row] = yield q(
    `SELECT qa.*, t.title AS task_title, t.status AS task_status, t.version AS task_version,
       t.queue_state, t.queue_fencing_epoch, t.queue_policy, t.queue_max_attempts,
       t.queue_lease_ttl_s, t.queue_auto_retry, t.assignee_kind, t.assignee_id
     FROM queue_attempts qa JOIN tasks t ON t.id = qa.task_id
     WHERE qa.id = ? AND qa.agent_id = ?`,
    attemptId, agentId,
  )
  if (!row) throw new NotFoundError('Attempt unavailable')
  // 确保该任务仍对当前身份可见（不泄露已改派任务的新状态）
  const range = taskRange(agent)
  const visibleTask = yield q('SELECT id FROM tasks WHERE id=? AND ' + range.sql, positive(row.task_id), ...range.args)
  if (!visibleTask.length) throw new NotFoundError('Attempt unavailable')
  return {
    ...presentAttempt(row),
    taskTitle: String(row.task_title),
    taskStatus: String(row.task_status),
    taskVersion: num(row.task_version),
    queueState: String(row.queue_state),
    currentFencingEpoch: num(row.queue_fencing_epoch),
    queuePolicy: String(row.queue_policy),
    queueMaxAttempts: num(row.queue_max_attempts),
    queueLeaseTtlS: num(row.queue_lease_ttl_s),
    queueAutoRetry: Boolean(row.queue_auto_retry),
  }
}

function* listTaskAttemptsGen(taskId: number): Steps<Row> {
  const [task] = yield q(
    `SELECT id, title, status, version, assignee_kind, assignee_id, assignee_name,
       queue_enabled, queue_policy, queue_max_attempts, queue_lease_ttl_s,
       queue_fencing_epoch, queue_state, queue_auto_retry, ${BLOCKED_EXPR} AS blocked
     FROM tasks WHERE id = ?`,
    taskId,
  )
  if (!task) throw new NotFoundError('Task unavailable')
  const rows = yield q(
    `SELECT qa.*, a.name AS agent_name
     FROM queue_attempts qa LEFT JOIN agent_tokens a ON a.id = qa.agent_id
     WHERE qa.task_id = ? ORDER BY qa.attempt_no DESC, qa.id DESC`,
    taskId,
  )
  const attempts: Row[] = rows.map(r => ({
    ...presentAttempt(r),
    agentName: String(r.agent_name ?? ''),
  }))
  const activeAttempt = attempts.find(a => isAttemptActive(String(a.state))) ?? null
  return {
    taskId: positive(task.id),
    taskStatus: String(task.status),
    taskVersion: num(task.version),
    blocked: Boolean(task.blocked),
    assigneeKind: String(task.assignee_kind),
    assigneeId: String(task.assignee_id),
    assigneeName: String(task.assignee_name ?? ''),
    queueEnabled: Boolean(task.queue_enabled),
    queuePolicy: String(task.queue_policy),
    queueMaxAttempts: num(task.queue_max_attempts),
    queueLeaseTtlS: num(task.queue_lease_ttl_s),
    queueFencingEpoch: num(task.queue_fencing_epoch),
    queueState: String(task.queue_state),
    queueAutoRetry: Boolean(task.queue_auto_retry),
    externalExecutionStopGuaranteed: false,
    activeAttempt,
    attempts,
  }
}

function* claimGen(cmd: ClaimCommand, pg: boolean): Steps<{ result: Row; replayed: boolean; event?: QueueEvent }> {
  const lock = pg ? ' FOR UPDATE' : ''
  if (pg) yield queryLock(pg)
  const agent = yield* loadAgent(cmd.agentId, 'queue:claim', lock)
  const replayed = yield* checkReceipt(cmd.agentId, cmd.key.keyHash, cmd.key.inputHash, 'queue_claim', agent)
  if (replayed) {
    return { result: { ...replayed, leaseProofIssued: true, proofAvailable: false }, replayed: true }
  }
  const now = yield* dbNowIso(pg)
  let task: Row | undefined
  if (cmd.taskId !== undefined) {
    const [found] = yield q(
      `SELECT tasks.*, ${BLOCKED_EXPR} AS blocked FROM tasks WHERE id = ?` + lock,
      cmd.taskId,
    )
    if (!found || found.assignee_kind !== 'agent' || String(found.assignee_id) !== String(cmd.agentId)) {
      throw new NotFoundError('Task unavailable')
    }
    task = found
    if (cmd.version !== undefined && num(task.version) !== cmd.version) {
      queueConflict('Task version conflict', 'version_conflict')
    }
    if (!Number(task.queue_enabled)) queueConflict('Auto-claim is disabled for this task', 'queue_disabled')
    if (task.status !== 'todo' && task.status !== 'doing') queueConflict('Task is not open', 'task_closed')
    if (task.blocked) queueConflict('Task blocked by unfinished prerequisites', 'dependency_blocked')
    if (String(task.queue_state) === 'unknown') {
      queueConflict('Previous execution outcome is unknown and awaits owner recovery', 'recovery_required')
    }
    if (String(task.queue_state) !== 'queued') {
      queueConflict('Task is not claimable in current queue state', 'not_claimable')
    }
  } else {
    const [found] = yield q(
      `SELECT tasks.*, ${BLOCKED_EXPR} AS blocked FROM tasks
       WHERE queue_enabled = 1 AND assignee_kind = 'agent' AND assignee_id = ?
         AND status IN ('todo','doing') AND queue_state = 'queued'
         AND NOT (${BLOCKED_EXPR})
         AND NOT EXISTS (SELECT 1 FROM queue_attempts qa WHERE qa.task_id = tasks.id AND qa.state IN ('leased','running'))
       ORDER BY CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END,
         ${deadlineMsExpr(pg)} ASC, id DESC
       LIMIT 1` + lock,
      String(cmd.agentId),
    )
    if (!found) queueConflict('No claimable task available', 'no_available_task')
    task = found
  }
  const taskId = positive(task.id)
  const [active] = yield q(
    "SELECT id, fencing_epoch, lease_until FROM queue_attempts WHERE task_id = ? AND state IN ('leased','running')" + lock,
    taskId,
  )
  if (active) {
    queueConflict('Task already has an active lease', 'lease_active')
  }
  const [lastAttempt] = yield q(
    'SELECT attempt_no, operation_id FROM queue_attempts WHERE task_id = ? ORDER BY attempt_no DESC LIMIT 1',
    taskId,
  )
  const attemptNo = num(lastAttempt?.attempt_no ?? 0) + 1
  const nextEpoch = num(task.queue_fencing_epoch ?? 0) + 1
  const ttlS = num(task.queue_lease_ttl_s ?? 300)
  const leaseUntil = new Date(Date.parse(now) + ttlS * 1000).toISOString()
  const operationId = cmd.operationId ?? (lastAttempt?.operation_id ? String(lastAttempt.operation_id) : `task-${taskId}-op`)

  const [savedTask] = yield q(
    `UPDATE tasks SET status='doing', queue_state='leased', queue_fencing_epoch=?,
       version=version+1, updated_at=?
     WHERE id=? AND version=? AND queue_enabled=1 AND queue_state='queued' RETURNING *`,
    nextEpoch, now, taskId, num(task.version),
  )
  if (!savedTask) queueConflict('Task changed concurrently', 'version_conflict')

  const [attempt] = yield q(
    `INSERT INTO queue_attempts(task_id,agent_id,worker_id_opaque,attempt_no,lease_id_hash,
       fencing_epoch,lease_until,last_heartbeat,operation_id,state,version,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,'leased',1,?) RETURNING *`,
    taskId, cmd.agentId, cmd.workerId, attemptNo, cmd.leaseIdHash,
    nextEpoch, leaseUntil, now, operationId, now,
  )
  const attemptId = positive(attempt.id)
  const taskVersion = num(savedTask.version)
  yield* recordActivity(
    taskId,
    { kind: 'agent', id: String(cmd.agentId), name: agent.name },
    'queue_claim',
    String(task.status),
    String(savedTask.status),
    taskVersion,
    cmd.requestId,
    now,
    `attempt #${attemptNo} epoch ${nextEpoch}`,
  )

  const allowedResources: Row = {
    task: '/api/agent/tasks/' + taskId,
    attempt: '/api/agent/queue/attempts/' + attemptId,
  }
  if (task.source_kind === 'note' && task.source_id != null) {
    const srcId = positive(task.source_id)
    if (yield* noteAvailable(srcId, agent)) {
      allowedResources.sourceNote = '/api/agent/notes/' + srcId
    }
  }

  const baseReceipt: Row = {
    taskId,
    attemptId,
    attemptNo,
    fencingEpoch: nextEpoch,
    leaseUntil,
    version: 1,
    taskVersion,
    state: 'leased',
    taskStatus: String(savedTask.status),
    queuePolicy: String(savedTask.queue_policy),
    queueLeaseTtlS: ttlS,
    operationId,
    allowedResources,
    updatedAt: now,
  }
  yield* saveReceipt(cmd.agentId, cmd.key.keyHash, cmd.key.inputHash, 'queue_claim', taskId, attemptId, baseReceipt, now, pg)
  yield* recordAudit(cmd.agentId, 'queue_claim', taskId, 200, cmd.requestId, String(savedTask.status), taskVersion, now)

  return {
    result: { ...baseReceipt, leaseProof: cmd.leaseProof, leaseProofIssued: true, proofAvailable: true, replayed: false },
    replayed: false,
    event: {
      type: 'task.queue.claimed',
      taskId,
      attemptId,
      fencingEpoch: nextEpoch,
      agentId: cmd.agentId,
      severity: 'info',
      summary: `Task #${taskId} claimed (attempt #${attemptNo}, epoch ${nextEpoch})`,
      occurredAt: now,
      payload: { taskId, attemptId, attemptNo, fencingEpoch: nextEpoch, agentId: cmd.agentId },
    },
  }
}

function queryLock(pg: boolean): Statement {
  return pg
    ? q("SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext('task_dependencies'))")
    : q('SELECT 1')
}

function* verifyActiveAttempt(
  attemptId: number,
  agentId: number,
  fencingEpoch: number,
  leaseIdHash: string,
  version: number,
  taskVersion: number | undefined,
  now: string,
  lock: string,
): Steps<{ attempt: Row; task: Row }> {
  const [attempt] = yield q('SELECT * FROM queue_attempts WHERE id = ? AND agent_id = ?' + lock, attemptId, agentId)
  if (!attempt) throw new NotFoundError('Attempt unavailable')
  const [task] = yield q(`SELECT tasks.*, ${BLOCKED_EXPR} AS blocked FROM tasks WHERE id = ?` + lock, positive(attempt.task_id))
  if (!task) throw new NotFoundError('Task unavailable')

  if (task.assignee_kind !== 'agent' || String(task.assignee_id) !== String(agentId)) {
    queueConflict('Task assignee changed; old attempt rejected', 'fence_rejected_assignee')
  }
  if (!isAttemptActive(String(attempt.state))) {
    queueConflict('Attempt is no longer active', 'fence_rejected_state')
  }
  if (num(attempt.fencing_epoch) !== fencingEpoch || num(task.queue_fencing_epoch) !== fencingEpoch) {
    queueConflict('Fencing epoch mismatch; stale attempt rejected', 'fence_rejected_epoch')
  }
  if (!hashesEqual(String(attempt.lease_id_hash), leaseIdHash)) {
    queueConflict('Invalid lease proof', 'fence_rejected_lease')
  }
  if (Date.parse(iso(attempt.lease_until)) <= Date.parse(now)) {
    queueConflict('Lease has expired; write rejected', 'lease_expired')
  }
  if (num(attempt.version) !== version) {
    queueConflict('Attempt version conflict', 'version_conflict')
  }
  if (taskVersion !== undefined && num(task.version) !== taskVersion) {
    queueConflict('Task version conflict', 'task_version_conflict')
  }
  if (task.status !== 'todo' && task.status !== 'doing') {
    queueConflict('Task is no longer open', 'task_closed')
  }
  if (task.blocked) {
    queueConflict('Task blocked by unfinished prerequisites', 'dependency_blocked')
  }
  return { attempt, task }
}

function* heartbeatGen(cmd: HeartbeatCommand, pg: boolean): Steps<{ result: Row; replayed: boolean }> {
  const lock = pg ? ' FOR UPDATE' : ''
  if (pg) yield queryLock(pg)
  const agent = yield* loadAgent(cmd.agentId, 'queue:report', lock)
  const replayed = yield* checkReceipt(cmd.agentId, cmd.key.keyHash, cmd.key.inputHash, 'queue_heartbeat', agent)
  if (replayed) return { result: replayed, replayed: true }
  const now = yield* dbNowIso(pg)
  const { attempt, task } = yield* verifyActiveAttempt(
    cmd.attemptId, cmd.agentId, cmd.fencingEpoch, cmd.leaseIdHash, cmd.version, cmd.taskVersion, now, lock,
  )
  const taskId = positive(task.id)
  const ttlS = num(task.queue_lease_ttl_s ?? 300)
  const leaseUntil = new Date(Date.parse(now) + ttlS * 1000).toISOString()
  const nextCheckpoint = cmd.checkpointRef !== undefined ? cmd.checkpointRef : (attempt.checkpoint_ref == null ? null : String(attempt.checkpoint_ref))
  const nextExternalRunId = cmd.externalRunId !== undefined ? cmd.externalRunId : (attempt.external_run_id == null ? null : String(attempt.external_run_id))

  const progress = nextProgress(attempt, cmd.progress, nextExternalRunId, cmd.kettu, now)
  const [saved] = yield q(
    `UPDATE queue_attempts SET state='running', last_heartbeat=?, lease_until=?,
       progress_summary=?, checkpoint_ref=?, external_run_id=?, version=version+1
     WHERE id=? AND version=? AND fencing_epoch=? AND state IN ('leased','running') RETURNING *`,
    now, leaseUntil, progress, nextCheckpoint, nextExternalRunId, cmd.attemptId, cmd.version, cmd.fencingEpoch,
  )
  if (!saved) queueConflict('Attempt changed concurrently', 'version_conflict')
  // 纯心跳不递增 tasks.version，保持交付阶段 taskVersion 稳定；状态已为 running 时跳过无变化写入。
  if (String(task.queue_state) !== 'running') {
    yield q(
      "UPDATE tasks SET queue_state='running' WHERE id=? AND queue_fencing_epoch=? AND queue_state<>'running'",
      taskId, cmd.fencingEpoch,
    )
  }

  const receipt: Row = {
    taskId,
    attemptId: positive(saved.id),
    fencingEpoch: num(saved.fencing_epoch),
    state: String(saved.state),
    version: num(saved.version),
    taskVersion: num(task.version),
    lastHeartbeat: iso(saved.last_heartbeat),
    leaseUntil: iso(saved.lease_until),
    checkpointRef: saved.checkpoint_ref == null ? null : String(saved.checkpoint_ref),
    externalRunId: saved.external_run_id == null ? null : String(saved.external_run_id),
    operationId: saved.operation_id == null ? null : String(saved.operation_id),
  }
  yield* saveReceipt(cmd.agentId, cmd.key.keyHash, cmd.key.inputHash, 'queue_heartbeat', taskId, cmd.attemptId, receipt, now, pg)
  yield* recordAudit(cmd.agentId, 'queue_heartbeat', taskId, 200, cmd.requestId, String(task.status), num(task.version), now)
  return { result: { ...receipt, replayed: false }, replayed: false }
}

function* failGen(cmd: FailCommand, pg: boolean): Steps<{ result: Row; replayed: boolean; event?: QueueEvent }> {
  const lock = pg ? ' FOR UPDATE' : ''
  if (pg) yield queryLock(pg)
  const agent = yield* loadAgent(cmd.agentId, 'queue:report', lock)
  const replayed = yield* checkReceipt(cmd.agentId, cmd.key.keyHash, cmd.key.inputHash, 'queue_fail', agent)
  if (replayed) return { result: replayed, replayed: true }
  const now = yield* dbNowIso(pg)
  const { attempt, task } = yield* verifyActiveAttempt(
    cmd.attemptId, cmd.agentId, cmd.fencingEpoch, cmd.leaseIdHash, cmd.version, cmd.taskVersion, now, lock,
  )
  const taskId = positive(task.id)
  const attemptNo = num(attempt.attempt_no)
  const requeue = canAutoRetry({
    policy: String(task.queue_policy),
    autoRetry: Boolean(task.queue_auto_retry),
    attemptNo,
    maxAttempts: num(task.queue_max_attempts ?? 1),
    retryClass: cmd.retryClass,
  })
  const nextQueueState = requeue ? 'queued' : 'failed'
  const nextEpoch = num(task.queue_fencing_epoch) + 1

  const [savedAttempt] = yield q(
    `UPDATE queue_attempts SET state='failed', failure_code=?, retry_class=?, release_reason=?,
       finished_at=?, version=version+1
     WHERE id=? AND version=? AND fencing_epoch=? AND state IN ('leased','running') RETURNING *`,
    cmd.failureCode, cmd.retryClass, cmd.reason || null, now, cmd.attemptId, cmd.version, cmd.fencingEpoch,
  )
  if (!savedAttempt) queueConflict('Attempt changed concurrently', 'version_conflict')
  const [savedTask] = yield q(
    `UPDATE tasks SET queue_state=?, queue_fencing_epoch=?, version=version+1, updated_at=?
     WHERE id=? AND version=? RETURNING *`,
    nextQueueState, nextEpoch, now, taskId, num(task.version),
  )
  if (!savedTask) queueConflict('Task changed concurrently', 'version_conflict')
  const taskVersion = num(savedTask.version)
  yield* recordActivity(
    taskId,
    { kind: 'agent', id: String(cmd.agentId), name: agent.name },
    requeue ? 'queue_auto_requeue' : 'queue_fail',
    String(task.status),
    String(savedTask.status),
    taskVersion,
    cmd.requestId,
    now,
    `${cmd.failureCode}${requeue ? ' (requeued)' : ''}`,
  )
  const receipt: Row = {
    taskId,
    attemptId: positive(savedAttempt.id),
    fencingEpoch: nextEpoch,
    state: 'failed',
    queueState: nextQueueState,
    requeued: requeue,
    failureCode: cmd.failureCode,
    retryClass: cmd.retryClass,
    version: num(savedAttempt.version),
    taskVersion,
    operationId: savedAttempt.operation_id == null ? null : String(savedAttempt.operation_id),
    finishedAt: now,
  }
  yield* saveReceipt(cmd.agentId, cmd.key.keyHash, cmd.key.inputHash, 'queue_fail', taskId, cmd.attemptId, receipt, now, pg)
  yield* recordAudit(cmd.agentId, 'queue_fail', taskId, 200, cmd.requestId, String(savedTask.status), taskVersion, now)
  return {
    result: { ...receipt, replayed: false },
    replayed: false,
    event: {
      type: 'task.queue.failed',
      taskId,
      attemptId: cmd.attemptId,
      fencingEpoch: nextEpoch,
      agentId: cmd.agentId,
      severity: 'warning',
      summary: `Task #${taskId} queue attempt #${attemptNo} failed (${cmd.failureCode})`,
      occurredAt: now,
      payload: { taskId, attemptId: cmd.attemptId, attemptNo, failureCode: cmd.failureCode, requeued: requeue },
    },
  }
}

function* submitGen(cmd: SubmitCommand, pg: boolean): Steps<{ result: Row; replayed: boolean; event?: QueueEvent }> {
  const lock = pg ? ' FOR UPDATE' : ''
  if (pg) yield queryLock(pg)
  const agent = yield* loadAgent(cmd.agentId, 'queue:report', lock)
  const replayed = yield* checkReceipt(cmd.agentId, cmd.key.keyHash, cmd.key.inputHash, 'queue_submit', agent)
  if (replayed) return { result: replayed, replayed: true }
  const now = yield* dbNowIso(pg)
  const { attempt, task } = yield* verifyActiveAttempt(
    cmd.attemptId, cmd.agentId, cmd.fencingEpoch, cmd.leaseIdHash, cmd.version, cmd.taskVersion, now, lock,
  )
  const taskId = positive(task.id)
  if (cmd.resultNoteId != null) {
    if (!(yield* noteAvailable(cmd.resultNoteId, agent, pg ? ' FOR SHARE' : ''))) {
      throw new NotFoundError('Note unavailable')
    }
  }
  const nextEpoch = num(task.queue_fencing_epoch) + 1
  const [savedAttempt] = yield q(
    `UPDATE queue_attempts SET state='submitted', finished_at=?, version=version+1
     WHERE id=? AND version=? AND fencing_epoch=? AND state IN ('leased','running') RETURNING *`,
    now, cmd.attemptId, cmd.version, cmd.fencingEpoch,
  )
  if (!savedAttempt) queueConflict('Attempt changed concurrently', 'version_conflict')
  const [savedTask] = yield q(
    `UPDATE tasks SET status='in_review', queue_state='submitted', queue_fencing_epoch=?,
       delivery_summary=?, result_note_id=?, submitted_at=?, updated_at=?, version=version+1
     WHERE id=? AND version=? RETURNING *`,
    nextEpoch, cmd.summary || null, cmd.resultNoteId, now, now, taskId, num(task.version),
  )
  if (!savedTask) queueConflict('Task changed concurrently', 'version_conflict')
  const taskVersion = num(savedTask.version)
  yield* recordActivity(
    taskId,
    { kind: 'agent', id: String(cmd.agentId), name: agent.name },
    'queue_submit',
    String(task.status),
    'in_review',
    taskVersion,
    cmd.requestId,
    now,
    `attempt #${num(attempt.attempt_no)} submitted for review`,
  )
  const receipt: Row = {
    taskId,
    attemptId: positive(savedAttempt.id),
    fencingEpoch: nextEpoch,
    state: 'submitted',
    status: 'in_review',
    queueState: 'submitted',
    version: num(savedAttempt.version),
    taskVersion,
    ...(cmd.resultNoteId != null ? { resultNoteId: cmd.resultNoteId } : {}),
    operationId: savedAttempt.operation_id == null ? null : String(savedAttempt.operation_id),
    updatedAt: now,
  }
  yield* saveReceipt(cmd.agentId, cmd.key.keyHash, cmd.key.inputHash, 'queue_submit', taskId, cmd.attemptId, receipt, now, pg)
  yield* recordAudit(cmd.agentId, 'queue_submit', taskId, 200, cmd.requestId, 'in_review', taskVersion, now)
  return {
    result: { ...receipt, replayed: false },
    replayed: false,
    event: {
      type: 'task.queue.submitted',
      taskId,
      attemptId: cmd.attemptId,
      fencingEpoch: nextEpoch,
      agentId: cmd.agentId,
      severity: 'info',
      summary: `Task #${taskId} submitted via queue attempt #${num(attempt.attempt_no)}`,
      occurredAt: now,
      payload: { taskId, attemptId: cmd.attemptId, attemptNo: num(attempt.attempt_no), resultNoteId: cmd.resultNoteId },
    },
  }
}

function* ownerActionGen(cmd: OwnerActionCommand, pg: boolean): Steps<{ result: Row; event?: QueueEvent }> {
  const lock = pg ? ' FOR UPDATE' : ''
  if (pg) yield queryLock(pg)
  const now = yield* dbNowIso(pg)
  const [task] = yield q(`SELECT tasks.*, ${BLOCKED_EXPR} AS blocked FROM tasks WHERE id = ?` + lock, cmd.taskId)
  if (!task) throw new NotFoundError('Task unavailable')
  if (num(task.version) !== cmd.version) queueConflict('Task version conflict', 'version_conflict')
  const open = task.status === 'todo' || task.status === 'doing'
  if (cmd.action === 'retry' && !open && task.status !== 'in_review') {
    queueConflict('Cannot retry a closed task', 'task_closed')
  }
  if (cmd.action === 'retry' && task.blocked) {
    queueConflict('Task blocked by unfinished prerequisites', 'dependency_blocked')
  }
  if (cmd.action === 'retry' && task.assignee_kind !== 'agent') {
    queueConflict('Assign an agent before retrying via queue', 'invalid_assignee')
  }

  const [active] = yield q(
    "SELECT * FROM queue_attempts WHERE task_id = ? AND state IN ('leased','running')" + lock,
    cmd.taskId,
  )
  const nextEpoch = num(task.queue_fencing_epoch ?? 0) + 1
  const failureCode = cmd.action === 'release' ? 'owner_released'
    : cmd.action === 'retry' ? 'owner_retry'
      : 'owner_cancelled'
  if (active) {
    yield q(
      `UPDATE queue_attempts SET state='cancelled', failure_code=?, release_reason=?,
         finished_at=?, version=version+1
       WHERE id=?`,
      failureCode, cmd.reason || null, now, positive(active.id),
    )
  }

  let nextStatus = String(task.status)
  let nextQueueState = String(task.queue_state)
  let nextQueueEnabled = Number(task.queue_enabled)
  let cancelledAtSql = ''
  const extraArgs: Value[] = []

  if (cmd.action === 'release') {
    nextQueueState = nextQueueEnabled && open ? 'queued' : 'idle'
  } else if (cmd.action === 'retry') {
    nextQueueEnabled = 1
    nextQueueState = 'queued'
    if (task.status === 'in_review') nextStatus = 'doing'
  } else {
    if (cmd.cancelTask && (open || task.status === 'in_review')) {
      nextStatus = 'cancelled'
      cancelledAtSql = ', cancelled_at=?'
      extraArgs.push(now)
    }
    nextQueueState = 'idle'
  }

  const [savedTask] = yield q(
    `UPDATE tasks SET status=?, queue_enabled=?, queue_state=?, queue_fencing_epoch=?,
       updated_at=?, version=version+1${cancelledAtSql}
     WHERE id=? AND version=? RETURNING *`,
    nextStatus, nextQueueEnabled, nextQueueState, nextEpoch, now, ...extraArgs, cmd.taskId, cmd.version,
  )
  if (!savedTask) queueConflict('Task changed concurrently', 'version_conflict')
  const taskVersion = num(savedTask.version)
  yield* recordActivity(
    cmd.taskId,
    { kind: 'owner', id: 'owner', name: 'owner' },
    'queue_' + cmd.action,
    String(task.status),
    nextStatus,
    taskVersion,
    cmd.requestId,
    now,
    cmd.reason || failureCode,
  )

  return {
    result: {
      taskId: cmd.taskId,
      version: taskVersion,
      status: nextStatus,
      queueEnabled: Boolean(nextQueueEnabled),
      queueState: nextQueueState,
      fencingEpoch: nextEpoch,
      cancelledAttemptId: active ? positive(active.id) : null,
      externalExecutionStopGuaranteed: false,
      updatedAt: now,
    },
  }
}

function* expireDueGen(limit: number, pg: boolean): Steps<{ expired: number; requeued: number; unknown: number; events: QueueEvent[] }> {
  const lock = pg ? ' FOR UPDATE SKIP LOCKED' : ''
  if (pg) yield queryLock(pg)
  const now = yield* dbNowIso(pg)
  const candidates = yield q(
    `SELECT id, task_id, agent_id, attempt_no, fencing_epoch, lease_until
     FROM queue_attempts
     WHERE state IN ('leased','running') AND lease_until <= ?
     ORDER BY lease_until ASC LIMIT ?` + lock,
    now, limit,
  )
  let expired = 0
  let requeued = 0
  let unknown = 0
  const events: QueueEvent[] = []
  for (const row of candidates) {
    const attemptId = positive(row.id)
    const taskId = positive(row.task_id)
    const [task] = yield q(`SELECT tasks.*, ${BLOCKED_EXPR} AS blocked FROM tasks WHERE id = ?` + (pg ? ' FOR UPDATE' : ''), taskId)
    if (!task) continue
    const [attempt] = yield q(
      "SELECT * FROM queue_attempts WHERE id=? AND state IN ('leased','running') AND lease_until <= ?" + (pg ? ' FOR UPDATE' : ''),
      attemptId, now,
    )
    if (!attempt) continue
    const attemptNo = num(attempt.attempt_no)
    const nextEpoch = num(task.queue_fencing_epoch ?? 0) + 1
    const open = task.status === 'todo' || task.status === 'doing'
    const shouldRequeue = open && !task.blocked && Number(task.queue_enabled) === 1 && canAutoRetry({
      policy: String(task.queue_policy),
      autoRetry: Boolean(task.queue_auto_retry),
      attemptNo,
      maxAttempts: num(task.queue_max_attempts ?? 1),
      retryClass: null,
    })
    const nextQueueState = !open ? 'idle' : shouldRequeue ? 'queued' : 'unknown'
    yield q(
      "UPDATE queue_attempts SET state='expired', failure_code='lease_expired', finished_at=?, version=version+1 WHERE id=?",
      now, attemptId,
    )
    const [savedTask] = yield q(
      'UPDATE tasks SET queue_state=?, queue_fencing_epoch=?, version=version+1, updated_at=? WHERE id=? RETURNING version',
      nextQueueState, nextEpoch, now, taskId,
    )
    if (savedTask) {
      yield* recordActivity(
        taskId,
        { kind: 'system', id: 'system', name: 'scheduler' },
        shouldRequeue ? 'queue_auto_requeue' : 'queue_expired',
        String(task.status),
        String(task.status),
        num(savedTask.version),
        'scheduler-expiry-' + attemptId,
        now,
        `attempt #${attemptNo} expired${shouldRequeue ? ' (auto-requeued)' : ' (unknown)'}`,
      )
    }
    expired += 1
    if (shouldRequeue) requeued += 1
    else unknown += 1
    events.push({
      type: 'task.queue.expired',
      taskId,
      attemptId,
      fencingEpoch: nextEpoch,
      agentId: positive(attempt.agent_id),
      severity: 'warning',
      summary: `Task #${taskId} lease expired on attempt #${attemptNo}${shouldRequeue ? ' (requeued)' : ' (unknown outcome)'}`,
      occurredAt: now,
      payload: { taskId, attemptId, attemptNo, fencingEpoch: nextEpoch, requeued: shouldRequeue, queueState: nextQueueState },
    })
  }
  return { expired, requeued, unknown, events }
}

function* lookupReceiptGen(agentId: number, keyHash: string): Steps<Row | undefined> {
  const agent = yield* loadAgent(agentId, 'either')
  const [row] = yield q(
    'SELECT action, resource_id, attempt_id, receipt_json FROM queue_receipts WHERE agent_id=? AND key_hash=?',
    agentId, keyHash,
  )
  if (!row) return undefined
  const range = taskRange(agent)
  const visibleTask = yield q('SELECT id FROM tasks WHERE id=? AND ' + range.sql, positive(row.resource_id), ...range.args)
  if (!visibleTask.length) throw new NotFoundError('Task unavailable')
  const receipt = jsonObj(row.receipt_json)
  delete receipt.leaseProof
  const attemptState = receipt.state
  delete receipt.state
  return { action: String(row.action), ...receipt, attemptState }
}

function store(run: <T>(steps: Steps<T>, write: boolean) => Promise<T>, pg: boolean): QueueStore {
  return {
    available: (agentId, filter) => run(availableGen(agentId, filter, pg), false),
    getAttempt: (attemptId, agentId) => run(getAttemptGen(attemptId, agentId), false),
    listTaskAttempts: taskId => run(listTaskAttemptsGen(taskId), false),
    claim: cmd => run(claimGen(cmd, pg), true),
    heartbeat: cmd => run(heartbeatGen(cmd, pg), true),
    fail: cmd => run(failGen(cmd, pg), true),
    submit: cmd => run(submitGen(cmd, pg), true),
    ownerAction: cmd => run(ownerActionGen(cmd, pg), true),
    expireDue: (limit = 100) => run(expireDueGen(limit, pg), true),
    lookupReceipt: (agentId, keyHash) => run(lookupReceiptGen(agentId, keyHash), false),
  }
}

export function sqliteQueue(exec: (sql: string, args: Value[]) => Rows, transaction: <T>(fn: () => T) => T): QueueStore {
  return store(async (steps, write) => {
    const run = () => {
      let step = steps.next()
      while (!step.done) step = steps.next(exec(step.value.sql, step.value.args))
      return step.value
    }
    return write ? transaction(run) : run()
  }, false)
}

export function pgQueue(uow: UnitOfWork & QueryExecutor): QueueStore {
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
