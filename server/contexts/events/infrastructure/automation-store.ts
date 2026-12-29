import type {
  ActionHistoryEntry, ActionRun, ActionSpec, ActionStatus, AutomationOptions,
  Fact, Preview, RecentRun, ReplayPreview, ReplayResult, Rule, RuleListItem,
  Run, RunPage, RunStatus, Spec,
} from '../../../../shared/automation.js'
import { incidents } from '../../../../shared/automation.js'
import { ConflictError, NotFoundError, ValidationError } from '../../../shared/domain/errors.js'
import type { ActionOutcome, Audit, AutomationStore, Change, ClaimedAction } from '../application/automation.js'
import { positive, sanitizeSummary, type Row } from '../domain/event.js'
import {
  BACKOFF_BASE_MS, evaluate, GLOBAL_BUDGET, LEASE_MS, MAX_ATTEMPTS,
  recomputeRunStatus, RULE_BATCH, RULE_RATE_LIMIT, sanitizeAutomationError,
  WINDOW_MS, type RunFilter,
} from '../domain/automation.js'
import { convertToTaskGen, iso, jsonObj, q, type Runner, type Steps } from './event-store.js'

const ACTION_ORDER = new Map<string, number>([['task', 1], ['suggest', 2], ['notify', 3]])

function parseHistory(raw: unknown): ActionHistoryEntry[] {
  if (Array.isArray(raw)) return raw as ActionHistoryEntry[]
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) return parsed as ActionHistoryEntry[]
    } catch { /* ignore */ }
  }
  return []
}

function appendHistory(raw: unknown, at: string, reason: string): string {
  const list = parseHistory(raw)
  list.push({ at, reason })
  return JSON.stringify(list.slice(-20))
}

export function rule(row: Row): Rule {
  return {
    ...JSON.parse(String(row.spec)), id: Number(row.id), name: String(row.name), enabled: !!row.enabled,
    version: Number(row.version), startSeq: Number(row.start_seq), createdBy: String(row.created_by), updatedAt: String(row.updated_at),
  }
}

function presentAction(row: Row): ActionRun {
  return {
    actionId: String(row.action_id) as ActionRun['actionId'],
    operationKey: String(row.operation_key),
    status: String(row.status) as ActionStatus,
    attempt: Number(row.attempt ?? 0),
    receiptRef: row.receipt_ref == null ? null : String(row.receipt_ref),
    retryAt: row.retry_at == null ? null : String(row.retry_at),
    leaseUntil: row.lease_until == null ? null : String(row.lease_until),
    error: row.error == null ? null : String(row.error),
    history: parseHistory(row.history),
  }
}

function presentRun(row: Row, actions: ActionRun[]): Run {
  return {
    id: Number(row.id),
    ruleId: Number(row.rule_id),
    eventId: Number(row.event_id),
    ruleVersion: Number(row.rule_version),
    matched: !!row.matched,
    status: String(row.status) as RunStatus,
    attempt: Number(row.attempt ?? 0),
    error: row.error == null ? null : String(row.error),
    startedAt: String(row.started_at),
    finishedAt: row.finished_at == null ? null : String(row.finished_at),
    snapshot: JSON.parse(String(row.snapshot)) as Run['snapshot'],
    actions: [...actions].sort((a, b) => (ACTION_ORDER.get(a.actionId) ?? 9) - (ACTION_ORDER.get(b.actionId) ?? 9)),
  }
}

export function* getRule(id: number, lock = ''): Steps<Rule> {
  const [r] = yield q('SELECT * FROM automation_rules WHERE id=?' + lock, id)
  if (!r) throw new NotFoundError('Rule unavailable')
  return rule(r)
}

function* list(): Steps<RuleListItem[]> {
  const rows = yield q(`SELECT r.*,
    (SELECT started_at FROM automation_runs WHERE rule_id=r.id ORDER BY id DESC LIMIT 1) AS last_run,
    (SELECT error FROM automation_runs WHERE rule_id=r.id AND error IS NOT NULL ORDER BY id DESC LIMIT 1) AS last_error
    FROM automation_rules r ORDER BY r.id DESC`)
  if (!rows.length) return []
  const recentRows = yield q(`SELECT id, rule_id, event_id, rule_version, matched, status, started_at, finished_at, error
    FROM (
      SELECT id, rule_id, event_id, rule_version, matched, status, started_at, finished_at, error,
        ROW_NUMBER() OVER (PARTITION BY rule_id ORDER BY id DESC) AS rn
      FROM automation_runs
    ) t WHERE rn <= 3 ORDER BY rule_id DESC, id DESC`)
  const byRule = new Map<number, RecentRun[]>()
  for (const rr of recentRows) {
    const rid = Number(rr.rule_id)
    const bucket = byRule.get(rid) ?? []
    bucket.push({
      id: Number(rr.id),
      eventId: Number(rr.event_id),
      ruleVersion: Number(rr.rule_version),
      matched: !!rr.matched,
      status: String(rr.status) as RunStatus,
      startedAt: String(rr.started_at),
      finishedAt: rr.finished_at == null ? null : String(rr.finished_at),
      error: rr.error == null ? null : String(rr.error),
    })
    byRule.set(rid, bucket)
  }
  return rows.map(r => {
    const id = Number(r.id)
    return {
      ...rule(r),
      lastRun: r.last_run as string | null,
      lastError: r.last_error as string | null,
      recentRuns: byRule.get(id) ?? [],
    }
  })
}

function* loadOptions(): Steps<Omit<AutomationOptions, 'timeZone' | 'workerEnabled'>> {
  const monitorRows = yield q('SELECT id, name, group_name FROM monitors ORDER BY id ASC LIMIT 200')
  const assetRows = yield q('SELECT id, name FROM assets ORDER BY id ASC LIMIT 200')
  const assetTagRows = yield q(`SELECT l.asset_id, t.name FROM asset_tags l
    JOIN tags t ON t.id = l.tag_id ORDER BY l.asset_id ASC, t.id ASC`)
  const tagsByAsset = new Map<number, string[]>()
  for (const r of assetTagRows) {
    const aid = Number(r.asset_id)
    const list = tagsByAsset.get(aid) ?? []
    if (r.name) list.push(String(r.name))
    tagsByAsset.set(aid, list)
  }
  // 绝不读取 target 列（内含加密的 Webhook URL 或 SMTP 凭据）
  const channelRows = yield q('SELECT id, kind, enabled, events FROM notification_channels ORDER BY id ASC')
  const eventRows = yield q('SELECT id, type, summary, resource_id, occurred_at FROM domain_events ORDER BY id DESC LIMIT 30')
  return {
    monitors: monitorRows.map(m => ({ id: Number(m.id), name: String(m.name), group: m.group_name ? String(m.group_name) : null })),
    assets: assetRows.map(a => ({ id: Number(a.id), name: String(a.name), tags: tagsByAsset.get(Number(a.id)) ?? [] })),
    channels: channelRows.map(c => ({
      id: Number(c.id),
      kind: String(c.kind) as 'webhook' | 'email',
      enabled: !!c.enabled,
      events: String(c.events ?? '').split(',').filter(Boolean),
    })),
    events: eventRows.map(e => ({
      id: Number(e.id),
      type: String(e.type),
      summary: sanitizeSummary(e.summary, 120),
      resourceId: String(e.resource_id),
      occurredAt: iso(e.occurred_at),
    })),
  }
}

function* validateTarget(spec: Spec): Steps<void> {
  const id = spec.conditionSpec.resourceId
  const source = spec.triggerSpec.type.split('.')[0]
  if (id) {
    const query = source === 'monitor' ? q('SELECT id FROM monitors WHERE id=?', positive(id))
      : source === 'asset' ? q('SELECT id FROM assets WHERE id=?', positive(id))
      : source === 'task' ? q('SELECT id FROM tasks WHERE id=?', positive(id))
      : source === 'backup' ? q('SELECT id FROM backup_runs WHERE run_key=?', id)
      : q('SELECT id FROM host_alert_rules WHERE host_id=? UNION SELECT id FROM host_alert_episodes WHERE host_id=? LIMIT 1', id, id)
    if (!(yield query).length) throw new NotFoundError('Resource unavailable')
  }
  for (const a of spec.actionSpecs) {
    if (a.id === 'notify' && !(yield q('SELECT id FROM notification_channels WHERE id=? AND enabled=1', a.channelId)).length)
      throw new NotFoundError('Channel unavailable')
  }
}

export function* fact(id: number): Steps<Fact> {
  const [row] = yield q(`SELECT e.*, h.status FROM domain_events e
    LEFT JOIN event_handlings h ON h.event_id=e.id WHERE e.id=?`, id)
  if (!row) throw new NotFoundError('Event unavailable')
  return yield* factFromRow(row)
}

function* factFromRow(row: Row): Steps<Fact> {
  const id = Number(row.id)
  const payload = jsonObj(row.payload_json)
  const f: Fact = {
    id, type: String(row.type), resourceId: String(row.resource_id), severity: String(row.severity),
    occurredAt: iso(row.occurred_at), summary: sanitizeSummary(row.summary), status: String(row.status ?? 'new'), tags: [],
  }
  if (payload.automated === true) f.automated = true
  const target = Number(f.resourceId)
  if (!Number.isSafeInteger(target) || target < 1) return f
  if (row.source === 'monitor') {
    const [monitor] = yield q('SELECT group_name FROM monitors WHERE id=?', target)
    f.missing = !monitor
    if (monitor?.group_name) f.tags.push(String(monitor.group_name))
    f.incident = String(payload.endReason ?? payload.kind)
    f.incidentId = Number(payload.incidentId) || undefined
  } else if (row.source === 'asset') {
    const tags = yield q(`SELECT t.name FROM assets a LEFT JOIN asset_tags l ON l.asset_id=a.id
      LEFT JOIN tags t ON t.id=l.tag_id WHERE a.id=? ORDER BY t.id`, target)
    f.missing = !tags.length
    f.tags = tags.filter(r => r.name).map(r => String(r.name))
  } else if (row.source === 'task') {
    const [task] = yield q('SELECT priority,source_kind FROM tasks WHERE id=?', target)
    f.missing = !task
    f.priority = task && String(task.priority)
    // 即便人工先转换，事件派生任务也不再进入自动链路。
    if (task?.source_kind === 'event') f.automated = true
  }
  return f
}

export function* auditAction(action: string, id: number, version: number, audit: Audit): Steps<void> {
  yield q(`INSERT INTO agent_audit(agent_id,action,resource_id,occurred_at,status,request_id,key_hash,input_hash,note_version,note_updated_at)
    VALUES(NULL,?,?,?,?,?,?,?,?,?)`, 'automation_' + action, id, Date.now(), action === 'create' ? 201 : 200,
    audit.requestId, audit.keyHash ?? null, audit.inputHash ?? null, version, new Date().toISOString())
}

function* save(pg: boolean, change: Change, id: number, version: number, spec: Spec | undefined, audit: Audit): Steps<Rule> {
  if (pg) yield q("SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext('automation-config'))")
  if (audit.keyHash) {
    const [old] = yield q('SELECT * FROM agent_audit WHERE agent_id IS NULL AND key_hash=?', audit.keyHash)
    if (old) {
      if (old.input_hash !== audit.inputHash || old.action !== 'automation_' + change) throw new ConflictError('Idempotency key reused')
      return yield* getRule(Number(old.resource_id))
    }
  }
  const now = new Date().toISOString()
  let row: Row
  if (!id && spec) {
    if ((yield q('SELECT id FROM automation_rules LIMIT 64')).length >= 64) throw new ConflictError('Rule limit reached')
    yield* validateTarget(spec)
    ;[row] = yield q(`INSERT INTO automation_rules(name,enabled,version,spec,start_seq,cursor_seq,created_by,updated_at)
      VALUES(?,0,1,?,0,0,'owner',?) RETURNING *`, spec.name, JSON.stringify(spec), now)
  } else {
    const current = yield* getRule(id, pg ? ' FOR UPDATE' : '')
    if (version !== current.version) throw new ConflictError('Rule version changed')
    if (change !== 'disable') yield* validateTarget(spec ?? current)
    if (spec) {
      ;[row] = yield q(`UPDATE automation_rules SET name=?,spec=?,version=version+1,updated_at=? WHERE id=? RETURNING *`,
        spec.name, JSON.stringify(spec), now, id)
    } else {
      const enable = change === 'enable'
      if (enable === current.enabled) throw new ConflictError('Rule already in requested state')
      const [state] = yield q('SELECT last_seq FROM event_publish_state WHERE id=1')
      const seq = Number(state?.last_seq ?? 0)
      ;[row] = yield q(`UPDATE automation_rules SET enabled=?,version=version+1,updated_at=?` +
        (enable ? ',start_seq=?,cursor_seq=?' : '') + ' WHERE id=? RETURNING *', Number(enable), now, ...(enable ? [seq, seq] : []), id)
    }
  }
  const result = rule(row)
  yield* auditAction(change, result.id, result.version, audit)
  return result
}

function* loadActionsForRuns(runIds: readonly number[]): Steps<Map<number, ActionRun[]>> {
  const map = new Map<number, ActionRun[]>()
  if (!runIds.length) return map
  const placeholders = runIds.map(() => '?').join(',')
  const rows = yield q(`SELECT * FROM automation_actions WHERE run_id IN (${placeholders})`, ...runIds)
  for (const r of rows) {
    const rid = Number(r.run_id)
    const list = map.get(rid) ?? []
    list.push(presentAction(r))
    map.set(rid, list)
  }
  return map
}

function* getRunWithActions(ruleId: number, runId: number, lock = ''): Steps<Run> {
  const [row] = yield q('SELECT * FROM automation_runs WHERE id=? AND rule_id=?' + lock, runId, ruleId)
  if (!row) throw new NotFoundError('Run unavailable')
  const actionRows = yield q('SELECT * FROM automation_actions WHERE run_id=?' + lock, runId)
  return presentRun(row, actionRows.map(presentAction))
}

function* listRuns(ruleId: number, filter: RunFilter): Steps<RunPage> {
  yield* getRule(ruleId)
  const where: string[] = ['rule_id=?']
  const args: (string | number)[] = [ruleId]
  if (filter.status) {
    where.push('status=?')
    args.push(filter.status)
  }
  if (filter.cursor) {
    where.push('id<?')
    args.push(filter.cursor)
  }
  const rows = yield q(
    `SELECT * FROM automation_runs WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`,
    ...args, filter.limit + 1,
  )
  const hasMore = rows.length > filter.limit
  const slice = hasMore ? rows.slice(0, filter.limit) : rows
  const actionsByRun = yield* loadActionsForRuns(slice.map(r => Number(r.id)))
  return {
    items: slice.map(r => presentRun(r, actionsByRun.get(Number(r.id)) ?? [])),
    nextCursor: hasMore ? String(slice[slice.length - 1]!.id) : null,
  }
}

function* insertPlannedRun(
  r: Rule,
  evRow: Row,
  nowStr: string,
  windowStartIso: string,
  replay: boolean,
): Steps<{ kind: 'planned' | 'skipped' | 'existing'; run?: Run }> {
  const eventId = Number(evRow.id)
  const [existing] = yield q('SELECT id FROM automation_runs WHERE rule_id=? AND event_id=?', r.id, eventId)
  if (existing) return { kind: 'existing' }

  const evFact = yield* factFromRow(evRow)
  const preview = evaluate(r, evFact)
  const snapshot = JSON.stringify({ rule: r, preview, replay })

  if (!preview.matched) {
    const [inserted] = yield q(
      `INSERT INTO automation_runs(rule_id,event_id,rule_version,snapshot,matched,status,started_at,finished_at,attempt,error)
       VALUES(?,?,?,?,0,'skipped',?,?,0,?)
       ON CONFLICT(rule_id,event_id) DO NOTHING RETURNING *`,
      r.id, eventId, r.version, snapshot, nowStr, nowStr, preview.reasons.join(',') || 'unmatched',
    )
    if (!inserted) return { kind: 'existing' }
    return { kind: 'skipped', run: presentRun(inserted, []) }
  }

  // 每规则每分钟限流（按已匹配的逻辑 run 计）
  const [rateRow] = yield q(
    'SELECT COUNT(*) AS cnt FROM automation_runs WHERE rule_id=? AND matched=1 AND started_at>=?',
    r.id, windowStartIso,
  )
  if (Number(rateRow?.cnt ?? 0) >= RULE_RATE_LIMIT) {
    const [inserted] = yield q(
      `INSERT INTO automation_runs(rule_id,event_id,rule_version,snapshot,matched,status,started_at,finished_at,attempt,error)
       VALUES(?,?,?,?,1,'skipped',?,?,0,'rate_limited')
       ON CONFLICT(rule_id,event_id) DO NOTHING RETURNING *`,
      r.id, eventId, r.version, snapshot, nowStr, nowStr,
    )
    if (!inserted) return { kind: 'existing' }
    return { kind: 'skipped', run: presentRun(inserted, []) }
  }

  const [inserted] = yield q(
    `INSERT INTO automation_runs(rule_id,event_id,rule_version,snapshot,matched,status,started_at,finished_at,attempt,error)
     VALUES(?,?,?,?,1,'pending',?,NULL,0,NULL)
     ON CONFLICT(rule_id,event_id) DO NOTHING RETURNING *`,
    r.id, eventId, r.version, snapshot, nowStr,
  )
  if (!inserted) return { kind: 'existing' }
  const runId = Number(inserted.id)
  const actions: ActionRun[] = []
  for (const a of preview.actions) {
    const [aRow] = yield q(
      `INSERT INTO automation_actions(run_id,action_id,operation_key,status,attempt,receipt_ref,retry_at,lease_until,started_at,error,history)
       VALUES(?,?,?,'pending',0,NULL,NULL,NULL,NULL,NULL,'[]')
       ON CONFLICT(run_id,action_id) DO NOTHING RETURNING *`,
      runId, a.id, a.operationKey,
    )
    if (aRow) actions.push(presentAction(aRow))
  }
  return { kind: 'planned', run: presentRun(inserted, actions) }
}

function* planForRule(pg: boolean, ruleId: number, nowMs: number): Steps<{ planned: number; skipped: number }> {
  const [rRow] = yield q('SELECT * FROM automation_rules WHERE id=?' + (pg ? ' FOR UPDATE' : ''), ruleId)
  if (!rRow || !rRow.enabled) return { planned: 0, skipped: 0 }
  const r = rule(rRow)
  let cursorSeq = Number(rRow.cursor_seq)
  const events = yield q(
    `SELECT e.*, h.status FROM domain_events e
     LEFT JOIN event_handlings h ON h.event_id=e.id
     WHERE e.publish_seq > ? ORDER BY e.publish_seq ASC LIMIT ?`,
    cursorSeq, RULE_BATCH,
  )
  if (!events.length) return { planned: 0, skipped: 0 }

  const nowStr = new Date(nowMs).toISOString()
  const windowStartIso = new Date(nowMs - WINDOW_MS).toISOString()
  let planned = 0
  let skipped = 0
  for (const ev of events) {
    const res = yield* insertPlannedRun(r, ev, nowStr, windowStartIso, false)
    if (res.kind === 'planned') planned++
    else if (res.kind === 'skipped') skipped++
    const seq = Number(ev.publish_seq)
    if (seq > cursorSeq) cursorSeq = seq
  }
  yield q('UPDATE automation_rules SET cursor_seq=? WHERE id=? AND cursor_seq < ?', cursorSeq, ruleId, cursorSeq)
  return { planned, skipped }
}

function* claimActionGen(pg: boolean, nowMs: number): Steps<{ claimed: ClaimedAction | null; budgetExhausted: boolean }> {
  // 与 save(enable/disable) 共用同一把咨询锁，保证禁用提交后不会再领取任何待执行动作
  if (pg) yield q("SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext('automation-config'))")
  const nowStr = new Date(nowMs).toISOString()
  const windowStartIso = new Date(nowMs - WINDOW_MS).toISOString()
  const leaseStr = new Date(nowMs + LEASE_MS).toISOString()

  const [budgetRow] = yield q('SELECT COUNT(*) AS cnt FROM automation_actions WHERE started_at >= ?', windowStartIso)
  if (Number(budgetRow?.cnt ?? 0) >= GLOBAL_BUDGET) {
    return { claimed: null, budgetExhausted: true }
  }

  const [candidate] = yield q(
    `SELECT a.run_id, a.action_id, a.operation_key, a.attempt, a.status, a.history,
       r.rule_id, r.event_id, r.snapshot
     FROM automation_actions a
     JOIN automation_runs r ON r.id = a.run_id
     JOIN automation_rules u ON u.id = r.rule_id
     WHERE u.enabled = 1
       AND (
         a.status = 'pending'
         OR (a.status = 'retrying' AND (a.retry_at IS NULL OR a.retry_at <= ?))
         OR (a.status = 'running' AND a.lease_until IS NOT NULL AND a.lease_until <= ?)
       )
     ORDER BY a.run_id ASC,
       CASE a.action_id WHEN 'task' THEN 1 WHEN 'suggest' THEN 2 ELSE 3 END ASC
     LIMIT 1` + (pg ? ' FOR UPDATE OF a SKIP LOCKED' : ''),
    nowStr, nowStr,
  )
  if (!candidate) return { claimed: null, budgetExhausted: false }

  const runId = Number(candidate.run_id)
  const actionId = String(candidate.action_id) as ClaimedAction['actionId']
  const prevStatus = String(candidate.status)
  const reason = prevStatus === 'running' ? 'lease_reclaimed' : prevStatus === 'retrying' ? 'retry_started' : 'started'
  const nextHistory = appendHistory(candidate.history, nowStr, reason)

  const [updated] = yield q(
    `UPDATE automation_actions
     SET status='running', attempt=attempt+1, started_at=?, lease_until=?, retry_at=NULL, error=NULL, history=?
     WHERE run_id=? AND action_id=? AND status=? AND attempt=?
     RETURNING *`,
    nowStr, leaseStr, nextHistory, runId, actionId, prevStatus, Number(candidate.attempt),
  )
  if (!updated) return { claimed: null, budgetExhausted: false }
  const attempt = Number(updated.attempt)
  yield q(
    `UPDATE automation_runs SET status='running', attempt = CASE WHEN attempt < ? THEN ? ELSE attempt END, finished_at=NULL
     WHERE id=?`,
    attempt, attempt, runId,
  )
  return {
    budgetExhausted: false,
    claimed: {
      runId,
      ruleId: Number(candidate.rule_id),
      eventId: Number(candidate.event_id),
      actionId,
      operationKey: String(candidate.operation_key),
      attempt,
      snapshot: JSON.parse(String(candidate.snapshot)) as Run['snapshot'],
      startedAt: nowStr,
    },
  }
}

function* recomputeRunRow(pg: boolean, runId: number, nowStr: string): Steps<void> {
  // PG 并发完成同一 run 的不同动作时先锁父行，防止双读快照把终态写回 running
  if (pg) yield q('SELECT id FROM automation_runs WHERE id=? FOR UPDATE', runId)
  const actionRows = yield q('SELECT status, error, attempt FROM automation_actions WHERE run_id=?', runId)
  const maxAttempt = actionRows.reduce((max, a) => Math.max(max, Number(a.attempt ?? 0)), 0)
  const summary = recomputeRunStatus(actionRows.map(a => ({
    status: String(a.status) as ActionStatus,
    error: a.error == null ? null : String(a.error),
  })))
  yield q(
    'UPDATE automation_runs SET status=?, attempt=?, finished_at=?, error=? WHERE id=?',
    summary.status, maxAttempt, summary.terminal ? nowStr : null, summary.error, runId,
  )
}

function* finishActionGen(
  pg: boolean,
  claimed: ClaimedAction,
  outcome: ActionOutcome,
  nowMs: number,
): Steps<'succeeded' | 'retrying' | 'failed' | 'stale'> {
  const nowStr = new Date(nowMs).toISOString()
  if (pg) yield q('SELECT id FROM automation_runs WHERE id=? FOR UPDATE', claimed.runId)
  const [cur] = yield q(
    'SELECT status, attempt, history FROM automation_actions WHERE run_id=? AND action_id=?',
    claimed.runId, claimed.actionId,
  )
  if (!cur || String(cur.status) !== 'running' || Number(cur.attempt) !== claimed.attempt) {
    return 'stale'
  }
  if (outcome.ok) {
    const nextHistory = appendHistory(cur.history, nowStr, outcome.note ?? 'succeeded')
    const [upd] = yield q(
      `UPDATE automation_actions
       SET status='succeeded', receipt_ref=?, lease_until=NULL, retry_at=NULL, error=NULL, history=?
       WHERE run_id=? AND action_id=? AND status='running' AND attempt=?
       RETURNING run_id`,
      outcome.receiptRef, nextHistory, claimed.runId, claimed.actionId, claimed.attempt,
    )
    if (!upd) return 'stale'
    yield* recomputeRunRow(pg, claimed.runId, nowStr)
    return 'succeeded'
  }
  const errCode = sanitizeAutomationError(outcome.error)
  const permanent = outcome.permanent === true || claimed.attempt >= MAX_ATTEMPTS
  if (permanent) {
    const nextHistory = appendHistory(cur.history, nowStr, errCode)
    const [upd] = yield q(
      `UPDATE automation_actions
       SET status='failed', lease_until=NULL, retry_at=NULL, error=?, history=?
       WHERE run_id=? AND action_id=? AND status='running' AND attempt=?
       RETURNING run_id`,
      errCode, nextHistory, claimed.runId, claimed.actionId, claimed.attempt,
    )
    if (!upd) return 'stale'
    yield* recomputeRunRow(pg, claimed.runId, nowStr)
    return 'failed'
  }
  const retryAt = new Date(nowMs + BACKOFF_BASE_MS * 2 ** (claimed.attempt - 1)).toISOString()
  const nextHistory = appendHistory(cur.history, nowStr, 'retry:' + errCode)
  const [upd] = yield q(
    `UPDATE automation_actions
     SET status='retrying', lease_until=NULL, retry_at=?, error=?, history=?
     WHERE run_id=? AND action_id=? AND status='running' AND attempt=?
     RETURNING run_id`,
    retryAt, errCode, nextHistory, claimed.runId, claimed.actionId, claimed.attempt,
  )
  if (!upd) return 'stale'
  yield* recomputeRunRow(pg, claimed.runId, nowStr)
  return 'retrying'
}

function* releaseActionGen(pg: boolean, claimed: ClaimedAction): Steps<void> {
  const nowStr = new Date().toISOString()
  if (pg) yield q('SELECT id FROM automation_runs WHERE id=? FOR UPDATE', claimed.runId)
  const [cur] = yield q(
    'SELECT status, attempt, history FROM automation_actions WHERE run_id=? AND action_id=?',
    claimed.runId, claimed.actionId,
  )
  if (!cur || String(cur.status) !== 'running' || Number(cur.attempt) !== claimed.attempt) return
  const nextHistory = appendHistory(cur.history, nowStr, 'released')
  yield q(
    `UPDATE automation_actions
     SET status='pending', lease_until=NULL, retry_at=NULL, started_at=NULL, attempt=attempt-1, history=?
     WHERE run_id=? AND action_id=? AND status='running' AND attempt=?`,
    nextHistory, claimed.runId, claimed.actionId, claimed.attempt,
  )
  yield* recomputeRunRow(pg, claimed.runId, nowStr)
}

function* executeNotifyGen(claimed: ClaimedAction, action: Extract<ActionSpec, { id: 'notify' }>): Steps<ActionOutcome> {
  const ev = claimed.snapshot.preview.event
  if (!ev.incidentId || !ev.incident || !incidents.includes(ev.incident as typeof incidents[number])) {
    return { ok: false, error: 'notification_event_invalid', permanent: true }
  }
  // 绝不读取 target 列，防止凭据进入日志或快照
  const [channel] = yield q('SELECT id, enabled, events FROM notification_channels WHERE id=?', action.channelId)
  if (!channel || !channel.enabled) {
    return { ok: false, error: 'channel_unavailable', permanent: true }
  }
  const subscribed = String(channel.events ?? '').split(',').filter(Boolean)
  if (!subscribed.includes(ev.incident)) {
    return { ok: false, error: 'channel_event_disabled', permanent: true }
  }
  const monitorId = Number(ev.resourceId)
  if (!Number.isSafeInteger(monitorId) || monitorId < 1) {
    return { ok: false, error: 'notification_event_invalid', permanent: true }
  }
  const dedup = ev.incidentId + ':' + ev.incident
  const [inserted] = yield q(
    `INSERT INTO notification_deliveries(channel_id,event,monitor_id,dedup)
     VALUES(?,?,?,?) ON CONFLICT(channel_id,dedup) DO NOTHING RETURNING id`,
    action.channelId, ev.incident, monitorId, dedup,
  )
  if (inserted) {
    return { ok: true, receiptRef: 'notification:' + Number(inserted.id), note: 'enqueued' }
  }
  const [existing] = yield q(
    'SELECT id FROM notification_deliveries WHERE channel_id=? AND dedup=?',
    action.channelId, dedup,
  )
  if (!existing) return { ok: false, error: 'notification_enqueue_failed' }
  return { ok: true, receiptRef: 'notification:' + Number(existing.id), note: 'deduplicated' }
}

function* executeSuggestGen(claimed: ClaimedAction, action: Extract<ActionSpec, { id: 'suggest' }>): Steps<ActionOutcome> {
  const [ev] = yield q('SELECT id FROM domain_events WHERE id=?', claimed.eventId)
  if (!ev) return { ok: false, error: 'event_unavailable', permanent: true }
  // 建议动作只写回执，绝不静默替代 owner ACK 修改 event_handlings
  return { ok: true, receiptRef: 'suggest:' + action.status + ':event:' + claimed.eventId, note: 'suggested:' + action.status }
}

function* executeActionGen(pg: boolean, claimed: ClaimedAction): Steps<ActionOutcome> {
  // 执行事务内复核启用状态（PG 取共享锁），阻止禁用提交后仍落业务动作
  const [ruleRow] = yield q('SELECT enabled FROM automation_rules WHERE id=?' + (pg ? ' FOR SHARE' : ''), claimed.ruleId)
  if (!ruleRow || !ruleRow.enabled) return { ok: false, error: 'rule_disabled' }
  const action = claimed.snapshot.preview.actions.find(a => a.id === claimed.actionId)
  if (!action) return { ok: false, error: 'action_missing_in_snapshot', permanent: true }
  if (action.id === 'task') {
    const res = yield* convertToTaskGen(claimed.eventId, {
      title: action.title, priority: action.priority, assigneeId: 'owner', assigneeKind: 'owner',
    }, { requestId: 'automation-' + claimed.runId }, pg)
    return { ok: true, receiptRef: 'task:' + res.task.id, note: res.deduplicated ? 'deduplicated' : 'created' }
  }
  if (action.id === 'suggest') return yield* executeSuggestGen(claimed, action)
  return yield* executeNotifyGen(claimed, action)
}

function* retryRunGen(pg: boolean, ruleId: number, runId: number, audit: Audit): Steps<Run> {
  const lock = pg ? ' FOR UPDATE' : ''
  const r = yield* getRule(ruleId, lock)
  if (!r.enabled) throw new ConflictError('Rule is disabled')
  const [runRow] = yield q('SELECT * FROM automation_runs WHERE id=? AND rule_id=?' + lock, runId, ruleId)
  if (!runRow) throw new NotFoundError('Run unavailable')
  const failed = yield q("SELECT action_id, history FROM automation_actions WHERE run_id=? AND status='failed'" + lock, runId)
  if (!failed.length) throw new ConflictError('No failed actions to retry')
  const nowStr = new Date().toISOString()
  for (const a of failed) {
    yield q(
      `UPDATE automation_actions SET status='pending', retry_at=NULL, lease_until=NULL, error=NULL, history=?
       WHERE run_id=? AND action_id=? AND status='failed'`,
      appendHistory(a.history, nowStr, 'manual_retry'), runId, String(a.action_id),
    )
  }
  yield* recomputeRunRow(pg, runId, nowStr)
  yield* auditAction('retry', ruleId, r.version, audit)
  return yield* getRunWithActions(ruleId, runId)
}

function* cancelRunGen(pg: boolean, ruleId: number, runId: number, audit: Audit): Steps<Run> {
  const lock = pg ? ' FOR UPDATE' : ''
  const r = yield* getRule(ruleId, lock)
  const [runRow] = yield q('SELECT * FROM automation_runs WHERE id=? AND rule_id=?' + lock, runId, ruleId)
  if (!runRow) throw new NotFoundError('Run unavailable')
  const cancellable = yield q(
    "SELECT action_id, history FROM automation_actions WHERE run_id=? AND status IN ('pending','retrying')" + lock,
    runId,
  )
  if (!cancellable.length) throw new ConflictError('No cancellable actions')
  const nowStr = new Date().toISOString()
  for (const a of cancellable) {
    yield q(
      `UPDATE automation_actions SET status='cancelled', retry_at=NULL, lease_until=NULL, history=?
       WHERE run_id=? AND action_id=? AND status IN ('pending','retrying')`,
      appendHistory(a.history, nowStr, 'manual_cancel'), runId, String(a.action_id),
    )
  }
  yield* recomputeRunRow(pg, runId, nowStr)
  yield* auditAction('cancel', ruleId, r.version, audit)
  return yield* getRunWithActions(ruleId, runId)
}

function* replayGen(
  pg: boolean,
  ruleId: number,
  input: { eventIds: number[]; confirm: boolean; version?: number },
  audit: Audit,
): Steps<ReplayPreview | ReplayResult> {
  const lock = pg && input.confirm ? ' FOR UPDATE' : ''
  const r = yield* getRule(ruleId, lock)
  if (input.confirm && input.version !== r.version) throw new ConflictError('Rule version changed')
  const placeholders = input.eventIds.map(() => '?').join(',')
  const evRows = yield q(
    `SELECT e.*, h.status FROM domain_events e
     LEFT JOIN event_handlings h ON h.event_id=e.id
     WHERE e.id IN (${placeholders}) ORDER BY e.publish_seq ASC`,
    ...input.eventIds,
  )
  if (evRows.length !== input.eventIds.length) throw new NotFoundError('Event unavailable')
  const existingRows = yield q(
    `SELECT event_id FROM automation_runs WHERE rule_id=? AND event_id IN (${placeholders})`,
    ruleId, ...input.eventIds,
  )
  const existingSet = new Set(existingRows.map(x => Number(x.event_id)))

  if (!input.confirm) {
    const previews: Preview[] = []
    for (const ev of evRows) {
      previews.push(evaluate(r, yield* factFromRow(ev)))
    }
    return { previews, alreadyPlanned: [...existingSet] }
  }

  const nowMs = Date.now()
  const nowStr = new Date(nowMs).toISOString()
  const windowStartIso = new Date(nowMs - WINDOW_MS).toISOString()
  let planned = 0
  let skipped = 0
  let existing = 0
  const runs: Run[] = []
  for (const ev of evRows) {
    const res = yield* insertPlannedRun(r, ev, nowStr, windowStartIso, true)
    if (res.kind === 'planned') {
      planned++
      if (res.run) runs.push(res.run)
    } else if (res.kind === 'skipped') {
      skipped++
      if (res.run) runs.push(res.run)
    } else {
      existing++
    }
  }
  yield* auditAction('replay', ruleId, r.version, audit)
  return { planned, skipped, existing, runs }
}

// 复用人工转换的事务、咨询锁、双向链接和 owner 业务键。
export function* createTask(pg: boolean, eventId: number, action: Extract<ActionSpec, { id: 'task' }>, runId: number): Steps<string> {
  const result = yield* convertToTaskGen(eventId, {
    title: action.title, priority: action.priority, assigneeId: 'owner', assigneeKind: 'owner',
  }, { requestId: 'automation-' + runId }, pg)
  return 'task:' + result.task.id
}

export function automationStore(run: Runner, pg: boolean): AutomationStore {
  return {
    list: () => run(list(), false),
    options: () => run(loadOptions(), false),
    get: id => run(getRule(id), false),
    fact: id => run(fact(id), false),
    save: (...args) => run(save(pg, ...args), true),
    runs: (ruleId, filter) => run(listRuns(ruleId, filter), false),
    retryRun: (ruleId, runId, audit) => run(retryRunGen(pg, ruleId, runId, audit), true),
    cancelRun: (ruleId, runId, audit) => run(cancelRunGen(pg, ruleId, runId, audit), true),
    replay: (ruleId, input, audit) => run(replayGen(pg, ruleId, input, audit), input.confirm),
    planOnce: async (nowMs = Date.now()) => {
      const enabledRows = await run((function* (): Steps<readonly Row[]> {
        return yield q('SELECT id FROM automation_rules WHERE enabled=1 ORDER BY id ASC')
      })(), false)
      let planned = 0
      let skipped = 0
      for (const r of enabledRows) {
        const res = await run(planForRule(pg, Number(r.id), nowMs), true)
        planned += res.planned
        skipped += res.skipped
      }
      return { planned, skipped }
    },
    claimAction: (nowMs = Date.now()) => run(claimActionGen(pg, nowMs), true),
    executeAction: async (claimed, signal) => {
      if (signal?.aborted) return { ok: false, error: 'aborted' }
      try {
        return await run(executeActionGen(pg, claimed), true)
      } catch (err) {
        const permanent = err instanceof NotFoundError || err instanceof ValidationError
        return { ok: false, error: sanitizeAutomationError(err), permanent }
      }
    },
    finishAction: (claimed, outcome, nowMs = Date.now()) => run(finishActionGen(pg, claimed, outcome, nowMs), true),
    releaseAction: claimed => run(releaseActionGen(pg, claimed), true),
  }
}
