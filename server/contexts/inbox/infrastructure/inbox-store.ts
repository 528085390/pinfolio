import type { QueryExecutor, UnitOfWork } from '../../../shared/domain/unit-of-work.js'
import { ConflictError, NotFoundError, UnauthorizedError } from '../../../shared/domain/errors.js'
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
      return row && view(row, agentId)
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
        result[item.target_kind === 'task' ? 'taskId' : 'noteId'] = id(item.target_id)
      }
      return { result, replayed: true }
    }
  }

  const now = new Date().toISOString()
  let row: Input
  let deduplicated: boolean | undefined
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
    }
  } else {
    const [current] = yield query('SELECT * FROM inbox_items WHERE id=?' + lock, cmd.id)
    if (!current) throw unavailable()
    const { edit } = cmd
    const convert = cmd.action === 'inbox_convert'
    checkVersion(current, edit, convert)
    const status = convert ? 'converted' : edit.status ?? String(current.status)
    const kind = edit.targetKind ?? 'note'
    let target: number | null = null
    if (convert) {
      if (kind === 'task') {
        const content = edit.content ?? String(current.content)
        const description = [content, current.source_url === content.trim() ? null : current.source_url].filter(Boolean).join('\n\n')
        target = id((yield* fromInbox(current, description, cmd.requestId, now)).id)
      } else target = id((yield { note: noteText(current, edit) })[0].id)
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
    row = updated
  }
  const result: Receipt = { id: id(row.id), version: id(row.version), updatedAt: iso(row.updated_at) }
  if (deduplicated !== undefined) result.deduplicated = deduplicated
  if (action === 'inbox_convert') result[row.target_kind === 'task' ? 'taskId' : 'noteId'] = id(row.target_id)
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
