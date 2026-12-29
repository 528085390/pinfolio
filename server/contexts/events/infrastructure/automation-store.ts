import type { Rule, Fact, Spec, ActionSpec } from '../../../../shared/automation.js'
import { ConflictError, NotFoundError } from '../../../shared/domain/errors.js'
import type { Audit, AutomationStore, Change } from '../application/automation.js'
import { positive, sanitizeSummary, type Row } from '../domain/event.js'
import { convertToTaskGen, iso, jsonObj, q, type Runner, type Steps } from './event-store.js'

export function rule(row: Row): Rule {
  return {
    ...JSON.parse(String(row.spec)), id: Number(row.id), name: String(row.name), enabled: !!row.enabled,
    version: Number(row.version), startSeq: Number(row.start_seq), createdBy: String(row.created_by), updatedAt: String(row.updated_at),
  }
}

export function* getRule(id: number, lock = ''): Steps<Rule> {
  const [r] = yield q('SELECT * FROM automation_rules WHERE id=?' + lock, id)
  if (!r) throw new NotFoundError('Rule unavailable')
  return rule(r)
}

function* list(): Steps<Awaited<ReturnType<AutomationStore['list']>>> {
  const rows = yield q(`SELECT r.*,
    (SELECT started_at FROM automation_runs WHERE rule_id=r.id ORDER BY id DESC LIMIT 1) AS last_run,
    (SELECT error FROM automation_runs WHERE rule_id=r.id AND error IS NOT NULL ORDER BY id DESC LIMIT 1) AS last_error
    FROM automation_rules r ORDER BY r.id DESC`)
  return rows.map(r => ({ ...rule(r), lastRun: r.last_run as string | null, lastError: r.last_error as string | null }))
}

function* validateTarget(spec: Spec) : Steps<void> {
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
  const payload = jsonObj(row.payload_json)
  const f: Fact = {
    id, type: String(row.type), resourceId: String(row.resource_id), severity: String(row.severity),
    occurredAt: iso(row.occurred_at), summary: sanitizeSummary(row.summary), status: String(row.status ?? 'new'), tags: [],
  }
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
    f.automated = task?.source_kind === 'event'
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
      const seq = Number(state.last_seq)
      ;[row] = yield q(`UPDATE automation_rules SET enabled=?,version=version+1,updated_at=?` +
        (enable ? ',start_seq=?,cursor_seq=?' : '') + ' WHERE id=? RETURNING *', Number(enable), now, ...(enable ? [seq, seq] : []), id)
    }
  }
  const result = rule(row)
  yield* auditAction(change, result.id, result.version, audit)
  return result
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
    get: id => run(getRule(id), false),
    fact: id => run(fact(id), false),
    save: (...args) => run(save(pg, ...args), true),
  }
}
