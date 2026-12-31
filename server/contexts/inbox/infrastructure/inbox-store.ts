import type { QueryExecutor, UnitOfWork } from '../../../shared/domain/unit-of-work.js'
import { ConflictError, ForbiddenError, NotFoundError, UnauthorizedError } from '../../../shared/domain/errors.js'
import { authorize } from '../../identity/domain/agent.js'
import { fromInbox } from '../../tasks/infrastructure/task-store.js'
import { identity } from '../../identity/infrastructure/agent-store.js'
import { checkVersion, conflict, id, invalid, noteText, parseTags,
  type InboxStore, type Input, type Mutation, type Receipt } from '../domain/inbox.js'

type Value = string | number | null
type Rows = readonly Input[]
type Statement = { sql: string; args: Value[] }
type Step = Statement | { note: string }
const query = (sql: string, ...args: Value[]): Statement => ({ sql, args })
const iso = (value: unknown) => new Date(value as string).toISOString()
const space = (agentId?: number) => agentId ? 'agent:' + agentId : 'owner'
const unavailable = () => new NotFoundError('Inbox item unavailable')

function view(row: Input, agentId?: number, summary = false) {
  return { id: id(row.id), title: row.title, sourceType: row.source_type, sourceUrl: row.source_url,
    priority: row.priority, tags: parseTags(row.tags), status: row.status, version: row.version,
    capturedAt: iso(row.captured_at), updatedAt: iso(row.updated_at),
    ...(summary ? {} : { content: row.content }),
    // 机器视图不投影目标引用，箱项授权不能推导便签权限。
    ...(agentId ? {} : { spaceKey: row.space_key, createdByKind: row.created_by_kind,
      createdById: row.created_by_id, createdByName: row.created_by_name,
      originItemId: row.origin_item_id && id(row.origin_item_id), targetKind: row.target_kind,
      targetId: row.target_id && id(row.target_id), convertedAt: row.converted_at && iso(row.converted_at),
      dismissedAt: row.dismissed_at && iso(row.dismissed_at) }) }
}

function repository(pg: boolean, run: (stmt: Statement) => Promise<Rows>, write: InboxStore['write']): InboxStore {
  return {
    write,
    async find(itemId, agentId) {
      const [row] = await run(query('SELECT * FROM inbox_items WHERE id=?' + (agentId ? ' AND space_key=?' : ''),
        itemId, ...(agentId ? [space(agentId)] : [])))
      if (!row) return undefined
      const base: Input = view(row, agentId)
      if (!agentId && row.status === 'converted' && row.target_id != null &&
          (row.target_kind === 'note' || row.target_kind === 'task')) {
        const targetId = id(row.target_id)
        const targetKind = String(row.target_kind)
        const linkRows = await run(query(
          `SELECT p.id, p.name, p.archived
           FROM project_links pl
           JOIN projects p ON p.id = pl.project_id
           WHERE pl.kind = ? AND pl.resource_id = ?
           ORDER BY p.id ASC`,
          targetKind, String(targetId),
        ))
        base.targetProjects = linkRows.map(p => ({
          id: id(p.id),
          name: String(p.name),
          archived: Boolean(p.archived),
        }))
        if (targetKind === 'note') {
          const [noteRow] = await run(query('SELECT scope FROM notes WHERE id = ?', targetId))
          if (noteRow) {
            base.targetScope = String(noteRow.scope) === 'project_only' ? 'project_only' : 'normal'
          }
        } else {
          const [taskRow] = await run(query(
            'SELECT id, status, assignee_kind, assignee_id, assignee_name, queue_enabled, queue_state, due_date, due_at FROM tasks WHERE id = ?',
            targetId,
          ))
          if (taskRow) {
            base.targetTask = {
              id: id(taskRow.id),
              status: String(taskRow.status),
              assigneeKind: String(taskRow.assignee_kind) === 'agent' ? 'agent' : 'owner',
              assigneeId: String(taskRow.assignee_id),
              assigneeName: String(taskRow.assignee_name),
              queueEnabled: Boolean(taskRow.queue_enabled),
              queueState: String(taskRow.queue_state ?? 'idle'),
              dueDate: taskRow.due_date == null ? null : String(taskRow.due_date),
              dueAt: taskRow.due_at == null ? null : iso(taskRow.due_at),
            }
          }
        }
      }
      return base
    },
    async list(f) {
      const where = ['TRUE']
      const args: Value[] = []
      const add = (sql: string, ...values: Value[]) => { where.push(sql); args.push(...values) }
      if (f.space) add('space_key=?', f.space)
      if (f.source) add('source_type=?', f.source)
      if (f.status !== 'all') add('status=?', f.status)
      if (f.cursor) add('(captured_at,id)<(?,?)', ...f.cursor)
      if (f.tag) add(pg ? 'tags @> ?::jsonb' : 'EXISTS (SELECT 1 FROM json_each(tags) WHERE value=?)',
        pg ? JSON.stringify([f.tag]) : f.tag)
      if (f.q) {
        const field = "lower(title || ' ' || content || ' ' || coalesce(source_url,''))"
        add((pg ? 'strpos(' : 'instr(') + field + ',lower(?))>0', f.q)
      }
      const rows = await run(query('SELECT * FROM inbox_items WHERE ' + where.join(' AND ') +
        ' ORDER BY captured_at DESC,id DESC LIMIT ?', ...args, f.limit + 1))
      return rows.map(row => view(row, f.agentId, true))
    },
  }
}

// 同一个事务步骤序列供两个执行器使用。SQLite 在 BEGIN IMMEDIATE 内全程同步，
// PG 在工作单元的同一连接上等待行锁，创建便签也复用该连接。
function imageMd(aid: number, name: string) {
  return '![' + name.replace(/[[\]\r\n]/g, '') + '](/api/attachments/' + aid + ')'
}
function fileMd(aid: number, name: string) {
  const label = name.replace(/[[\]\r\n]/g, '').trim() || ('attachment-' + aid)
  return '[' + label + '](/api/attachments/' + aid + ')'
}

function* mutate(cmd: Mutation, pg: boolean): Generator<Step, { result: Receipt; replayed: boolean }, Rows> {
  const lock = pg ? ' FOR UPDATE' : ''
  const { key, agentId, action } = cmd
  let name = 'owner'
  if (agentId) {
    const [agent] = yield query('SELECT id,name,scopes,expires_at,revoked_at FROM agent_tokens WHERE id=?' + lock, agentId)
    if (!agent) throw new UnauthorizedError()
    authorize(identity(agent), 'inbox:write')
    name = String(agent.name)
  } else if (pg) {
    // 单一所有者没有令牌行。锁住该 schema 的写入，连空集合的首次去重也串行化。
    yield query("SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext('inbox:owner'))")
    if (cmd.action === 'inbox_convert' && cmd.edit.targetKind === 'task') {
      yield query("SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext('task_dependencies'))")
    }
  }
  if (key) {
    const [prior] = yield query('SELECT * FROM agent_audit WHERE key_hash=? AND agent_id ' +
      (agentId ? '=?' : 'IS NULL'), key.keyHash, ...(agentId ? [agentId] : []))
    if (prior) {
      if (prior.input_hash !== key.inputHash || prior.action !== action) throw new ConflictError('Idempotency key reused')
      const result: Receipt = { id: id(prior.resource_id), version: id(prior.note_version), updatedAt: String(prior.note_updated_at) }
      if (action === 'inbox_capture') result.deduplicated = !!prior.deduplicated
      if (action === 'inbox_convert') {
        const [item] = yield query('SELECT target_kind,target_id FROM inbox_items WHERE id=?' +
          (agentId ? ' AND space_key=?' : ''), result.id, ...(agentId ? [space(agentId)] : []))
        if (!item) throw unavailable()
        const targetId = id(item.target_id)
        const targetKind = String(item.target_kind)
        result[targetKind === 'task' ? 'taskId' : 'noteId'] = targetId
        if (!agentId && cmd.action === 'inbox_convert' && cmd.edit.projects?.length) {
          const linkRows = yield query(
            'SELECT project_id FROM project_links WHERE kind=? AND resource_id=? ORDER BY project_id ASC',
            targetKind, String(targetId),
          )
          const linkedSet = new Set(linkRows.map(r => id(r.project_id)))
          const requestedIds = cmd.edit.projects.map(p => p.id)
          if (requestedIds.some(pid => !linkedSet.has(pid))) {
            throw new ConflictError('Target resource is no longer linked to all requested projects', {
              code: 'target_unlinked',
              includeCode: true,
              details: { resourceId: targetId, targetKind, projectIds: [...linkedSet] },
            })
          }
          result.projectIds = requestedIds
        }
        if (!agentId && cmd.action === 'inbox_convert' && targetKind === 'note' && cmd.edit.scope !== undefined) {
          const [noteRow] = yield query('SELECT scope FROM notes WHERE id=?', targetId)
          result.scope = noteRow && String(noteRow.scope) === 'project_only' ? 'project_only' : cmd.edit.scope
        }
        if (!agentId && cmd.action === 'inbox_convert' && targetKind === 'task' &&
            (cmd.edit.assigneeKind !== undefined || cmd.edit.queueEnabled !== undefined ||
             cmd.edit.dueDate !== undefined || cmd.edit.dueAt !== undefined)) {
          const [taskRow] = yield query(
            'SELECT assignee_kind, assignee_id, assignee_name, queue_enabled, queue_state FROM tasks WHERE id=?',
            targetId,
          )
          if (taskRow) {
            result.assigneeKind = String(taskRow.assignee_kind) === 'agent' ? 'agent' : 'owner'
            result.assigneeId = String(taskRow.assignee_id)
            result.assigneeName = String(taskRow.assignee_name)
            result.queueEnabled = Boolean(taskRow.queue_enabled)
            result.queueState = String(taskRow.queue_state ?? 'idle')
          }
        }
      }
      return { result, replayed: true }
    }
  }

  const now = new Date().toISOString()
  let row: Input
  let deduplicated: boolean | undefined
  let createdTaskMeta: Pick<Receipt, 'assigneeKind' | 'assigneeId' | 'assigneeName' | 'queueEnabled' | 'queueState'> | undefined
  if (cmd.action === 'inbox_capture') {
    const c = cmd.capture
    const [existing] = yield query('SELECT id,version,updated_at FROM inbox_items WHERE space_key=? AND content_fingerprint=?' +
      (c.origin ? ' AND id=?' : '') + ' ORDER BY id LIMIT 1' + lock,
      space(agentId), c.fingerprint, ...(c.origin ? [c.origin] : []))
    if (c.origin && !existing) throw unavailable()
    if (c.duplicate && !existing) invalid()
    deduplicated = !!existing && !c.duplicate
    if (deduplicated) row = existing
    else {
      const [inserted] = yield query(`INSERT INTO inbox_items(title,content,source_type,source_url,normalized_url,
        content_fingerprint,priority,tags,space_key,created_by_kind,created_by_id,created_by_name,
        origin_item_id,captured_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *`,
        c.title, c.content, c.source, c.url, c.normalized, c.fingerprint, c.priority, JSON.stringify(c.tags),
        space(agentId), agentId ? 'agent' : 'owner', String(agentId ?? 'owner'), name,
        existing ? id(existing.id) : null, now, now)
      row = inserted
      if (c.uploadIntents?.length) {
        const newId = id(row.id)
        for (const ui of c.uploadIntents) {
          yield query(
            `INSERT INTO inbox_upload_intents(item_id,client_intent_key,file_name,expected_bytes,mime,state,created_at,updated_at,finished_at)
             VALUES(?,?,?,?,?,'pending',?,?,NULL)`,
            newId, ui.key, ui.name, ui.bytes, ui.mime, now, now,
          )
        }
      }
    }
  } else {
    const [current] = yield query('SELECT * FROM inbox_items WHERE id=?' + lock, cmd.id)
    if (!current) throw unavailable()
    const { edit } = cmd
    const convert = cmd.action === 'inbox_convert'
    checkVersion(current, edit, convert)
    const status = convert ? 'converted' : edit.status ?? String(current.status)
    // 转换或忽略前校验不存在 pending 上传意图，防止跨客户端在附件尚未入库前抢先结束箱项。
    if (convert || (!convert && status === 'dismissed')) {
      const pendingIntents = yield query(
        "SELECT id, client_intent_key, file_name FROM inbox_upload_intents WHERE item_id=? AND state='pending' ORDER BY id ASC" + lock,
        cmd.id,
      )
      if (pendingIntents.length > 0) {
        throw new ConflictError('Pending attachment uploads must finish or be cancelled before continuing', {
          code: 'uploads_pending',
          includeCode: true,
        })
      }
    }
    const kind = edit.targetKind ?? 'note'
    const selectedProjects = convert && edit.projects?.length ? [...edit.projects] : []
    let target: number | null = null
    if (convert) {
      if (selectedProjects.length) {
        // 按项目 ID 升序加锁校验活跃状态与版本，避免并发多项目转换死锁或静默降级为无归属记录。
        const ordered = [...selectedProjects].sort((a, b) => a.id - b.id)
        for (const projRef of ordered) {
          const [proj] = yield query('SELECT id,archived,version FROM projects WHERE id=?' + lock, projRef.id)
          if (!proj) {
            throw new NotFoundError('Project unavailable', {
              code: 'project_unavailable',
              includeCode: true,
            })
          }
          if (Boolean(proj.archived)) {
            throw new ConflictError('Project is archived', {
              code: 'project_archived',
              includeCode: true,
              details: { projectId: projRef.id },
            })
          }
          if (Number(proj.version) !== projRef.version) {
            throw new ConflictError('Project changed. Refresh before continuing.', {
              code: 'project_conflict',
              includeCode: true,
              details: { projectId: projRef.id, currentVersion: Number(proj.version) },
            })
          }
        }
      }
      if (kind === 'task') {
        const content = edit.content ?? String(current.content)
        const description = [content, current.source_url === content.trim() ? null : current.source_url].filter(Boolean).join('\n\n')
        const projectId = selectedProjects[0]?.id ?? null
        let assigneeName = 'owner'
        if (edit.assigneeKind === 'agent') {
          const [assignee] = yield query(
            'SELECT id,name,scopes,expires_at,revoked_at FROM agent_tokens WHERE id=?' + lock,
            id(edit.assigneeId),
          )
          if (!assignee) {
            throw new NotFoundError('Assignee unavailable', { code: 'assignee_unavailable', includeCode: true })
          }
          if (assignee.revoked_at != null || Number(assignee.expires_at) <= Date.now()) {
            throw new ConflictError('Assignee token is revoked or expired', { code: 'assignee_unavailable', includeCode: true })
          }
          const agentScopes = identity(assignee).scopes
          if (!agentScopes.includes('tasks:read')) {
            throw new ForbiddenError('Assignee lacks tasks:read scope', { code: 'assignee_forbidden', includeCode: true })
          }
          if (edit.queueEnabled && (!agentScopes.includes('tasks:write') || !agentScopes.includes('queue:claim'))) {
            throw new ForbiddenError('Assignee lacks queue claim scopes', { code: 'assignee_queue_forbidden', includeCode: true })
          }
          assigneeName = String(assignee.name)
        }
        const createdTask = yield* fromInbox(current, description, cmd.requestId, now, {
          title: edit.title,
          priority: edit.priority,
          projectId,
          assigneeKind: edit.assigneeKind,
          assigneeId: edit.assigneeId,
          assigneeName,
          dueDate: edit.dueDate,
          dueAt: edit.dueAt,
          queueEnabled: edit.queueEnabled,
          queuePolicy: edit.queuePolicy,
          queueMaxAttempts: edit.queueMaxAttempts,
          queueLeaseTtlS: edit.queueLeaseTtlS,
          queueAutoRetry: edit.queueAutoRetry,
        })
        target = id(createdTask.id)
        if (edit.assigneeKind !== undefined || edit.queueEnabled !== undefined ||
            edit.dueDate !== undefined || edit.dueAt !== undefined) {
          createdTaskMeta = {
            assigneeKind: String(createdTask.assignee_kind) === 'agent' ? 'agent' : 'owner',
            assigneeId: String(createdTask.assignee_id),
            assigneeName: String(createdTask.assignee_name),
            queueEnabled: Boolean(createdTask.queue_enabled),
            queueState: String(createdTask.queue_state ?? 'idle'),
          }
        }
        if (projectId != null) {
          yield query(
            pg
              ? "INSERT INTO project_links(project_id,kind,resource_id,created_at) VALUES(?,'task',?,?) ON CONFLICT(project_id,kind,resource_id) DO NOTHING"
              : "INSERT OR IGNORE INTO project_links(project_id,kind,resource_id,created_at) VALUES(?,'task',?,?)",
            projectId, String(target), now,
          )
          yield query('UPDATE projects SET updated_at=? WHERE id=?', now, projectId)
        }
      } else {
        const staged = yield query(
          "SELECT attachment_id, kind, name FROM inbox_attachments WHERE item_id=? AND state='staging' ORDER BY id ASC" + lock,
          cmd.id,
        )
        const stagedIds: number[] = []
        const extraLines: string[] = []
        let baseNote = noteText(current, edit)
        for (const s of staged) {
          const aid = id(s.attachment_id)
          const [att] = yield query(
            'SELECT id' + (pg ? ', state' : '') + ' FROM attachments WHERE id=?' + lock,
            aid,
          )
          if (!att || (pg && att.state !== 'ready')) {
            throw new ConflictError('Staged attachment is not ready for conversion')
          }
          stagedIds.push(aid)
          const needle = '/api/attachments/' + aid
          if (!baseNote.includes(needle)) {
            extraLines.push(s.kind === 'image' ? imageMd(aid, String(s.name ?? '')) : fileMd(aid, String(s.name ?? '')))
          }
        }
        if (extraLines.length) baseNote = [baseNote, extraLines.join('\n')].filter(Boolean).join('\n\n')
        target = id((yield { note: baseNote })[0].id)
        if (stagedIds.length) {
          for (const aid of stagedIds) {
            yield query(
              pg
                ? 'INSERT INTO note_attachments(note_id,attachment_id,created_at) VALUES(?,?,?) ON CONFLICT(note_id,attachment_id) DO NOTHING'
                : 'INSERT OR IGNORE INTO note_attachments(note_id,attachment_id,created_at) VALUES(?,?,?)',
              target, aid, now,
            )
            yield query('UPDATE attachments SET note_id=COALESCE(note_id,?), orphaned_at=NULL WHERE id=?', target, aid)
          }
          yield query(
            "UPDATE inbox_attachments SET state='committed', committed_at=? WHERE item_id=? AND state='staging'",
            now, cmd.id,
          )
        }
        if (selectedProjects.length) {
          for (const projRef of selectedProjects) {
            yield query(
              pg
                ? "INSERT INTO project_links(project_id,kind,resource_id,created_at) VALUES(?,'note',?,?) ON CONFLICT(project_id,kind,resource_id) DO NOTHING"
                : "INSERT OR IGNORE INTO project_links(project_id,kind,resource_id,created_at) VALUES(?,'note',?,?)",
              projRef.id, String(target), now,
            )
            yield query('UPDATE projects SET updated_at=? WHERE id=?', now, projRef.id)
          }
          if (edit.scope === 'project_only') {
            yield query("UPDATE notes SET scope='project_only' WHERE id=?", target)
          }
        }
      }
    }
    const [updated] = yield convert
      ? query(`UPDATE inbox_items SET status='converted',target_kind=?,target_id=?,converted_at=?,updated_at=?,
          version=version+1 WHERE id=? AND version=? AND status='pending' RETURNING *`,
        kind, target, now, now, cmd.id, edit.version)
      : query(`UPDATE inbox_items SET title=?,tags=?,priority=?,status=?,dismissed_at=?,updated_at=?,version=version+1
          WHERE id=? AND version=? RETURNING *`, edit.title ?? String(current.title),
        JSON.stringify(edit.tags ?? parseTags(current.tags)), edit.priority ?? String(current.priority), status,
        status === 'dismissed' ? current.dismissed_at ? iso(current.dismissed_at) : now : null, now, cmd.id, edit.version)
    if (!updated) conflict()
    // 编辑原始分类/内容后，既有待审/进行中/成功建议一律标记为 stale，防止旧建议覆盖新人工分类。
    if (!convert && (edit.title !== undefined || edit.tags !== undefined || edit.priority !== undefined)) {
      yield query(
        `UPDATE inbox_enrichments SET status='stale', version=version+1, updated_at=?
         WHERE item_id=? AND status IN ('queued','running','succeeded')`,
        now, cmd.id,
      )
    }
    row = updated
  }
  const result: Receipt = { id: id(row.id), version: id(row.version), updatedAt: iso(row.updated_at) }
  if (deduplicated !== undefined) result.deduplicated = deduplicated
  if (action === 'inbox_convert') {
    result[row.target_kind === 'task' ? 'taskId' : 'noteId'] = id(row.target_id)
    if (cmd.action === 'inbox_convert') {
      if (cmd.edit.projects?.length) result.projectIds = cmd.edit.projects.map(p => p.id)
      if (row.target_kind === 'note' && cmd.edit.scope !== undefined) result.scope = cmd.edit.scope
      if (row.target_kind === 'task' && createdTaskMeta) Object.assign(result, createdTaskMeta)
    }
  }
  yield query(`INSERT INTO agent_audit(agent_id,action,resource_id,occurred_at,status,request_id,
    key_hash,input_hash,note_version,note_updated_at,deduplicated) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    agentId ?? null, action, result.id, Date.now(), action === 'inbox_capture' ? 201 : 200, cmd.requestId,
    key?.keyHash ?? null, key?.inputHash ?? null, result.version, result.updatedAt,
    deduplicated === undefined ? null : Number(deduplicated))
  return { result, replayed: false }
}

export function sqliteInbox(run: (sql: string, args: Value[]) => Rows, transaction: <T>(fn: () => T) => T,
  save: (content: string) => number) {
  return repository(false, async s => run(s.sql, s.args), async cmd => transaction(() => {
    const steps = mutate(cmd, false)
    let next = steps.next()
    while (!next.done) {
      const s = next.value
      next = steps.next('note' in s ? [{ id: save(s.note) }] : run(s.sql, s.args))
    }
    return next.value
  }))
}

export function pgInbox(uow: UnitOfWork & QueryExecutor, save: (content: string) => Promise<number>) {
  const run = async ({ sql, args }: Statement) => {
    let i = 0
    return (await uow.query(sql.replace(/\?/g, () => '$' + ++i), args)).rows
  }
  return repository(true, run, cmd => uow.withTransaction(async () => {
    const steps = mutate(cmd, true)
    let next = steps.next()
    while (!next.done) {
      const s = next.value
      next = steps.next('note' in s ? [{ id: await save(s.note) }] : await run(s))
    }
    return next.value
  }))
}
