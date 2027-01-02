import type { QueryExecutor, UnitOfWork } from '../../../shared/domain/unit-of-work.js'
import { ConflictError, ForbiddenError, NotFoundError, UnauthorizedError, ValidationError } from '../../../shared/domain/errors.js'
import { redactSecrets } from '../../../secrets/crypto.js'
import { notePreviewLabels, t } from '../../../i18n.js'
import { noteHeading } from '../../../../shared/note-preview.js'
import { shanghaiDay } from '../../../../shared/expiry.js'
import { monitorBucket } from '../../../../shared/monitor-status.js'
import { summarizeWatch } from '../../monitoring/domain/push-watch.js'
import { attachmentIdsIn } from '../../notes/domain/attachments.js'
import { authorize, positive, replay, scopes, type Agent, type AgentResourceMeta, type Intent, type AgentStore, type Action, type Audit, type Grant,
  type Page, type Query, type Receipt, type Row, type Write } from '../domain/agent.js'

type Value = string | number | null
type Execute = (sql: string, params: Value[]) => Promise<readonly Row[]>
type Service = { id: string; name: string }
const iso = (v: unknown) => new Date(v as string | number).toISOString()
const millis = (v: unknown) => v === null ? null : Number(v)
const label = (v: unknown) => redactSecrets(v).slice(0, 160)
const noteTitle = (v: unknown) => noteHeading(String(v ?? ''), undefined, notePreviewLabels()) || t('无标题')
const chunk = <T>(list: T[], size = 200): T[][] => {
  const out: T[][] = []
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size))
  return out
}
export function identity(row: Row) {
  const stored = String(row.scopes).split(',')
  const noteIds = stored.filter(s => /^note:[1-9][0-9]*$/.test(s)).map(s => positive(s.slice(5)))
  const taskIds = stored.filter(s => /^task:[1-9][0-9]*$/.test(s)).map(s => positive(s.slice(5)))
  const projectIds = stored.filter(s => /^project:[1-9][0-9]*$/.test(s)).map(s => positive(s.slice(8)))
  return {
    taskIds: stored.includes('task:*') ? '*' as const : taskIds,
    noteIds: stored.includes('note:*') ? '*' as const : noteIds,
    projectIds: stored.includes('project:*') ? '*' as const : projectIds,
    id: positive(row.id),
    scopes: scopes.filter(s => stored.includes(s)),
    expiresAt: Number(row.expires_at),
    revokedAt: millis(row.revoked_at),
  }
}

// ID 仅由正整数校验后的白名单和签发回执决定。内容中出现某个 ID 不授予权限。
export function taskRange(agent?: Agent) {
  if (!agent || agent.taskIds === '*') return { sql: 'TRUE', args: [] }
  const ids = agent.taskIds
  const granted = ids.length ? 'tasks.id IN (' + ids.map(() => '?').join(',') + ') OR ' : ''
  return { sql: '(' + granted + "(tasks.assignee_kind='agent' AND tasks.assignee_id=?) OR " +
    "(tasks.created_by_kind='agent' AND tasks.created_by_id=?))", args: [...ids, String(agent.id), String(agent.id)] }
}

export function visible(agent: Agent) {
  if (agent.noteIds === '*') return { sql: 'TRUE', args: [] }
  const ids = agent.noteIds
  const allowed = ids.length ? 'notes.id IN (' + ids.map(() => '?').join(',') + ') OR ' : ''
  return { sql: '(' + allowed + `EXISTS (SELECT 1 FROM agent_audit own
    WHERE own.agent_id=? AND own.action='note_create' AND own.key_hash IS NOT NULL AND own.resource_id=notes.id))`,
    args: [...ids, agent.id] }
}

export class SqlAgentStore implements AgentStore {
  constructor(private run: Execute, readonly write: AgentStore['write'], private ledger?: () => Service[]) {}

  async issue(g: Grant, hash: string) {
    const range = g.noteIds === '*' ? ['note:*'] : g.noteIds.map(id => 'note:' + id)
    if (g.taskIds === '*') range.push('task:*')
    else if (g.taskIds.length) {
      const existing = await this.run('SELECT id FROM tasks WHERE id IN (' + g.taskIds.map(() => '?').join(',') + ')', g.taskIds)
      if (existing.length !== g.taskIds.length) throw new ValidationError('Select existing tasks')
      range.push(...g.taskIds.map(id => 'task:' + id))
    }
    if (g.projectIds === '*') range.push('project:*')
    else if (g.projectIds.length) {
      const existing = await this.run('SELECT id FROM projects WHERE NOT archived AND id IN (' + g.projectIds.map(() => '?').join(',') + ')', g.projectIds)
      if (existing.length !== g.projectIds.length) throw new ValidationError('Select existing, unarchived projects')
      range.push(...g.projectIds.map(id => 'project:' + id))
    }
    if (g.noteIds !== '*' && g.noteIds.length) {
      const existing = await this.run('SELECT id FROM notes WHERE NOT archived AND id IN (' +
        g.noteIds.map(() => '?').join(',') + ')', g.noteIds)
      if (existing.length !== g.noteIds.length) throw new ValidationError('Select existing, unarchived notes')
    }
    const [row] = await this.run(`INSERT INTO agent_tokens(name,description,token_hash,scopes,created_at,expires_at)
      VALUES (?,?,?,?,?,?) RETURNING id`, [g.name, g.description, hash, [...g.scopes, ...range].join(','), g.createdAt, g.expiresAt])
    return positive(row.id)
  }

  async identify(hash: string) {
    const now = Date.now()
    const [row] = await this.run(`UPDATE agent_tokens SET last_used_at =
      CASE WHEN revoked_at IS NULL AND expires_at > ? THEN ? ELSE last_used_at END
      WHERE token_hash = ? RETURNING id,scopes,expires_at,revoked_at`, [now, now, hash])
    return row && identity(row)
  }

  async revoke(id: number) {
    return (await this.run('UPDATE agent_tokens SET revoked_at=COALESCE(revoked_at,?), authz_version=authz_version+1 WHERE id=? RETURNING id',
      [Date.now(), id])).length > 0
  }

  async update(id: number, input: { scopes: import('../domain/agent.js').Scope[]; noteIds: import('../domain/agent.js').NoteRange; taskIds: import('../domain/agent.js').NoteRange; projectIds: import('../domain/agent.js').NoteRange }) {
    const range: string[] = input.noteIds === '*' ? ['note:*'] : input.noteIds.map(n => 'note:' + n)
    if (input.taskIds === '*') range.push('task:*')
    else range.push(...input.taskIds.map(n => 'task:' + n))
    if (input.projectIds === '*') range.push('project:*')
    else range.push(...input.projectIds.map(n => 'project:' + n))
    const nextScopes = [...input.scopes, ...range].join(',')
    return (await this.run(
      'UPDATE agent_tokens SET scopes=?, authz_version=authz_version+1 WHERE id=? RETURNING id',
      [nextScopes, id],
    )).length > 0
  }

  async list({ limit, cursor }: Page, audit: boolean, id?: number) {
    const fields = audit
      ? 'id,agent_id,action,resource_id,occurred_at,status,request_id,note_version FROM agent_audit'
      : 'id,name,description,scopes,created_at,expires_at,revoked_at,last_used_at FROM agent_tokens'
    const rows = await this.run(`SELECT ${fields} WHERE ${audit ? 'agent_id IS NOT NULL' : 'TRUE'}${cursor ? ' AND id < ?' : ''}
      ${id ? audit ? ' AND agent_id = ?' : ' AND id = ?' : ''} ORDER BY id DESC LIMIT ?`,
      [...(cursor ? [cursor] : []), ...(id ? [id] : []), limit + 1])
    return rows.map(r => audit ? { id: positive(r.id), agentId: positive(r.agent_id), action: r.action,
      resourceId: r.resource_id === null ? null : positive(r.resource_id), status: r.status, requestId: r.request_id,
      occurredAt: Number(r.occurred_at), version: r.note_version } : { ...identity(r), name: r.name,
      description: r.description, createdAt: Number(r.created_at), lastUsedAt: millis(r.last_used_at) })
  }

  async resolveMeta(items: Row[]): Promise<AgentResourceMeta> {
    const noteIds = [...new Set(items.flatMap(it => Array.isArray(it.noteIds) ? (it.noteIds as number[]) : []))]
    const projectIds = [...new Set(items.flatMap(it => Array.isArray(it.projectIds) ? (it.projectIds as number[]) : []))]
    const taskIds = [...new Set(items.flatMap(it => Array.isArray(it.taskIds) ? (it.taskIds as number[]) : []))]
    const notes: AgentResourceMeta['notes'] = {}
    const projects: AgentResourceMeta['projects'] = {}
    const tasks: AgentResourceMeta['tasks'] = {}
    for (const part of chunk(noteIds)) {
      const ph = part.map(() => '?').join(',')
      const rows = await this.run(`SELECT id,content,archived,scope FROM notes WHERE id IN (${ph})`, part)
      const projByNote = new Map<string, Array<{ id: number; name: string; archived: boolean }>>()
      const strPart = part.map(String)
      const linkRows = await this.run(
        `SELECT pl.resource_id, p.id, p.name, p.archived
         FROM project_links pl JOIN projects p ON p.id = pl.project_id
         WHERE pl.kind = 'note' AND pl.resource_id IN (${strPart.map(() => '?').join(',')})
         ORDER BY p.id ASC`,
        strPart,
      )
      for (const l of linkRows) {
        const key = String(l.resource_id)
        const list = projByNote.get(key) ?? []
        list.push({ id: positive(l.id), name: label(l.name), archived: Boolean(l.archived) })
        projByNote.set(key, list)
      }
      for (const r of rows) {
        const id = positive(r.id)
        notes[String(id)] = {
          id,
          title: noteTitle(r.content),
          archived: Boolean(r.archived),
          scope: String(r.scope) === 'project_only' ? 'project_only' : 'normal',
          projects: projByNote.get(String(id)) ?? [],
        }
      }
    }
    for (const part of chunk(projectIds)) {
      const ph = part.map(() => '?').join(',')
      const rows = await this.run(`SELECT id,name,archived FROM projects WHERE id IN (${ph})`, part)
      for (const r of rows) {
        const id = positive(r.id)
        projects[String(id)] = { id, name: label(r.name), archived: Boolean(r.archived) }
      }
    }
    for (const part of chunk(taskIds)) {
      const ph = part.map(() => '?').join(',')
      const rows = await this.run(
        `SELECT t.id,t.title,t.status,t.project_id,p.name AS project_name
         FROM tasks t LEFT JOIN projects p ON p.id=t.project_id WHERE t.id IN (${ph})`,
        part,
      )
      for (const r of rows) {
        const id = positive(r.id)
        tasks[String(id)] = {
          id,
          title: label(r.title),
          status: String(r.status),
          projectId: r.project_id == null ? null : positive(r.project_id),
          projectName: r.project_name == null ? null : label(r.project_name),
        }
      }
    }
    return { notes, projects, tasks }
  }

  async audit(call: Audit, status: number) {
    await this.run(auditSql, auditValues(call, status))
  }

  async note(agent: Agent, id: number) {
    const range = visible(agent)
    const rows = await this.run(`SELECT notes.id,notes.content,notes.version,notes.updated_at,
      a.id AS file_id,a.name,a.kind,a.mime,a.bytes,a.sha256 FROM notes
      LEFT JOIN note_attachments link ON link.note_id=notes.id
      LEFT JOIN attachments a ON a.id=link.attachment_id${this.ledger ? '' : " AND a.state='ready'"}
      WHERE notes.id=? AND NOT notes.archived AND ${range.sql} ORDER BY a.id`, [id, ...range.args])
    if (!rows.length) throw new NotFoundError('Note unavailable')
    const row = rows[0]
    const text = redactSecrets(row.content)
    return { id, content: text.slice(0, 16000), truncated: text.length > 16000,
      updatedAt: iso(row.updated_at), version: row.version,
      attachments: rows.filter(r => r.file_id != null).map(r => fileInfo(r, positive(r.file_id))) }
  }

  async operation(agentId: number, keyHash: string, inputHash?: string, reader?: Agent) {
    const [row] = await this.run(prior, [agentId, keyHash])
    if (!row) return
    if (inputHash && inputHash !== row.input_hash) throw new ConflictError('Idempotency key reused')
    const id = positive(row.resource_id)
    if (reader && row.task_status) {
      authorize(reader, 'tasks:write')
      const range = taskRange(reader)
      if (!(await this.run('SELECT id FROM tasks WHERE id=? AND ' + range.sql, [id, ...range.args])).length) {
        throw new NotFoundError('Task unavailable')
      }
      const notes = visible(reader)
      const resultNoteId = row.task_result_note_id && reader.scopes.includes('notes:read') &&
        (await this.run('SELECT id FROM notes WHERE id=? AND NOT archived AND ' + notes.sql,
          [positive(row.task_result_note_id), ...notes.args])).length ? positive(row.task_result_note_id) : undefined
      return { action: row.action, id, version: row.note_version, updatedAt: row.note_updated_at, status: row.task_status, resultNoteId }
    }
    if (row.action === 'inbox_capture') {
      if (reader) authorize(reader, 'inbox:write')
      return { action: row.action, id, version: row.note_version, updatedAt: row.note_updated_at, deduplicated: !!row.deduplicated }
    }
    if (reader) {
      authorize(reader, 'notes:write')
      if (row.action === 'note_create' || row.action === 'note_update') {
        const range = visible(reader)
        if (!(await this.run('SELECT id FROM notes WHERE id=? AND NOT archived AND ' + range.sql, [id, ...range.args])).length) {
          throw new NotFoundError('Note unavailable')
        }
      } else if (row.action !== 'attachment_upload') throw new ForbiddenError()
    }
    if (row.action === 'attachment_upload') {
      const [file] = await this.run('SELECT name,kind,mime,bytes,sha256 FROM attachments WHERE id=?' +
        (this.ledger ? '' : " AND state='ready'"), [id])
      if (!file) throw new ConflictError('Staged file no longer available')
      return { action: row.action, ...fileInfo(file, id) }
    }
    return { action: row.action, id, version: row.note_version, updatedAt: row.note_updated_at }
  }

  async publish(intent: Intent, id: number) {
    // 文件本身不可变，回执版本恒为 1。未成功发布的孤立文件沿用原有清扫机制。
    const result = { id, version: 1, updatedAt: new Date().toISOString() }
    const values = auditValues(intent, 201, { write: intent, result })
    const inserted = await this.run(`INSERT INTO agent_audit(agent_id,action,resource_id,occurred_at,status,request_id,
      key_hash,input_hash,note_version,note_updated_at)
      SELECT ?,?,?,?,?,?,?,?,?,? FROM agent_tokens WHERE id=? AND revoked_at IS NULL AND expires_at>?
      ON CONFLICT(agent_id,key_hash) DO NOTHING RETURNING id`, [...values, intent.agentId, Date.now()])
    if (!inserted.length) {
      checkAccess((await this.run(access, [intent.agentId]))[0])
    }
    const saved = await this.operation(intent.agentId, intent.keyHash, intent.inputHash)
    if (!saved) throw new ConflictError('Check operation status')
    return saved
  }

  async read(action: Action, { q, limit, cursor, days }: Query, agent: Agent) {
    const take = limit + 1
    // 按 ID 分块读取，过滤只针对最终可见名称，隐藏字段不影响命中或翻页。
    const matches = (v: unknown) => label(v).toLowerCase().includes(q.toLowerCase())
    const names = async (sql: string, id: string, params: Value[] = []) => {
      let before = cursor
      const result: Row[] = []
      while (result.length < take) {
        const chunk = await this.run(sql + (before ? ' AND ' + id + ' < ?' : '') +
          ' ORDER BY ' + id + ' DESC LIMIT 100', [...params, ...(before ? [before] : [])])
        result.push(...chunk.filter(row => matches(row.name)))
        if (chunk.length < 100) break
        before = String(chunk.at(-1)!.id)
      }
      return result.slice(0, take)
    }
    if (action === 'service_list') {
      const key = 'id COLLATE "C"'
      const rows = this.ledger
        ? this.ledger().filter(s => (!cursor || Buffer.compare(Buffer.from(s.id), Buffer.from(cursor)) < 0) &&
          matches(s.name))
          .sort((a, b) => Buffer.compare(Buffer.from(b.id), Buffer.from(a.id))).slice(0, take)
        : await names('SELECT id,name,updated_at FROM services WHERE TRUE', key)
      return rows.map(r => ({ id: r.id, name: label(r.name),
        updatedAt: 'updated_at' in r ? iso(r.updated_at) : null }))
    }
    if (action === 'search') {
      // 与名称过滤一样，只对最终返回的脱敏文本匹配。
      const range = visible(agent)
      const results: Row[] = []
      const needle = q.toLowerCase()
      let before = cursor
      while (results.length < take) {
        const rows = await this.run(`SELECT id,content,version,updated_at FROM notes WHERE NOT archived
          AND ${range.sql}${before ? ' AND id < ?' : ''} ORDER BY id DESC LIMIT 50`,
          [...range.args, ...(before ? [before] : [])])
        for (const r of rows) {
          const text = redactSecrets(r.content)
          const content = text.slice(0, 16000)
          if (content.toLowerCase().includes(needle)) results.push({ id: positive(r.id), content,
            truncated: text.length > content.length, updatedAt: iso(r.updated_at), version: r.version })
        }
        if (rows.length < 50) break
        before = String(rows.at(-1)!.id)
      }
      return results
    }
    if (action === 'asset_expiring') {
      const today = shanghaiDay()
      const until = new Date(Date.parse(today) + days * 86400000).toISOString().slice(0, 10)
      const rows = await names(`SELECT id,name,expires_at,updated_at FROM assets WHERE status='active'
        AND expires_at BETWEEN ? AND ?`, 'id', [today, until])
      return rows.map(r => ({ id: positive(r.id), name: label(r.name), expiresAt: r.expires_at, updatedAt: iso(r.updated_at) }))
    }
    if (action !== 'monitor_status') throw new ForbiddenError()
    const rows = await names(`SELECT m.id,m.name,m.updated_at,m.active,m.interval,w.armed_at,w.last_received_at,w.missing_since,
      h.status,h.time FROM monitors m LEFT JOIN push_watch w ON w.monitor_id=m.id
      LEFT JOIN heartbeats h ON h.id=(SELECT id FROM heartbeats WHERE monitor_id=m.id ORDER BY time DESC,id DESC LIMIT 1)
      WHERE TRUE`, 'm.id')
    return rows.map(r => {
      const active = Boolean(r.active)
      const pushWatch = summarizeWatch({ active, interval: Number(r.interval), watch: !r.armed_at ? undefined : {
        armedAt: iso(r.armed_at), lastReceivedAt: r.last_received_at ? iso(r.last_received_at) : null,
        missingSince: r.missing_since ? iso(r.missing_since) : null, graceS: 0, notifiedAt: null,
      } })
      return { id: positive(r.id), name: label(r.name), updatedAt: iso(r.updated_at), lastBeatAt: r.time ? iso(r.time) : null,
        status: monitorBucket({ active, status: r.status === null ? null : Number(r.status), pushWatch }) }
    })
  }
}

function fileInfo(r: Row, id: number) {
  return { id, name: label(r.name), kind: r.kind, mime: r.mime, bytes: Number(r.bytes), sha256: r.sha256,
    url: '/api/attachments/' + id }
}

const auditSql = `INSERT INTO agent_audit(agent_id,action,resource_id,occurred_at,status,request_id,
  key_hash,input_hash,note_version,note_updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`
function auditValues(call: Audit, status: number, saved?: { write: Intent; result: Receipt }): Value[] {
  return [call.agentId, call.action, saved?.result.id ?? call.resourceId ?? null, Date.now(), status, call.requestId,
    saved?.write.keyHash ?? null, saved?.write.inputHash ?? null, saved?.result.version ?? null, saved?.result.updatedAt ?? null]
}

const access = 'SELECT id,scopes,expires_at,revoked_at FROM agent_tokens WHERE id=?'
const prior = 'SELECT action,resource_id,input_hash,note_version,note_updated_at,deduplicated,task_status,task_result_note_id FROM agent_audit WHERE agent_id=? AND key_hash=?'
const target = 'SELECT content,version FROM notes WHERE id=? AND NOT archived'
const links = 'SELECT attachment_id FROM note_attachments WHERE note_id=?'
function staged(w: Write, current: readonly Row[], pg: boolean) {
  const wanted = attachmentIdsIn(w.content)
  const linked = current.map(r => positive(r.attachment_id))
  if (linked.some(id => !wanted.includes(id))) throw new ForbiddenError('Cannot remove attachments')
  const added = wanted.filter(id => !linked.includes(id))
  if (added.length > 32) throw new ForbiddenError()
  return {
    ids: added,
    sql: `SELECT a.id FROM attachments a WHERE a.id IN (${added.map(() => '?').join(',')})
      AND EXISTS (SELECT 1 FROM agent_audit own WHERE own.agent_id=? AND own.action='attachment_upload'
        AND own.key_hash IS NOT NULL AND own.resource_id=a.id)
      AND NOT EXISTS (SELECT 1 FROM note_attachments link WHERE link.attachment_id=a.id)
      ${pg ? "AND a.state='ready' ORDER BY a.id FOR UPDATE" : ''}`,
  }
}

function checkAccess(row?: Row) {
  if (!row) throw new UnauthorizedError()
  const agent = identity(row)
  authorize(agent, 'notes:write')
  return visible(agent)
}
function checkTarget(w: Write, row?: Row) {
  if (!row) throw new NotFoundError('Note unavailable')
  if (w.version !== row.version) throw new ConflictError('Stale note version')
  const text = String(row.content)
  const wanted = new Set(attachmentIdsIn(w.content))
  if (text.length > 16000 || redactSecrets(text) !== text || attachmentIdsIn(text).some(id => !wanted.has(id))) {
    throw new ForbiddenError()
  }
}
function receipt(note: Receipt) {
  return { id: positive(note.id), version: positive(note.version), updatedAt: note.updatedAt }
}

export function pgAgentStore(uow: UnitOfWork & QueryExecutor, save: (w: Write) => Promise<Receipt>) {
  const run: Execute = async (sql, params) => {
    let i = 0
    return (await uow.query(sql.replace(/\?/g, () => '$' + ++i), params)).rows
  }
  return new SqlAgentStore(run, w => uow.withTransaction(async () => {
    // 同一身份串行确认去重键，防止并发重试和撤销穿透。便签另加行锁。
    const range = checkAccess((await run(access + ' FOR UPDATE', [w.agentId]))[0])
    const old = replay((await run(prior, [w.agentId, w.keyHash]))[0], w)
    if (old) return { result: old, replayed: true }
    if (w.resourceId) checkTarget(w, (await run(target + ' AND ' + range.sql + ' FOR UPDATE', [w.resourceId, ...range.args]))[0])
    const files = staged(w, w.resourceId ? await run(links, [w.resourceId]) : [], true)
    if (files.ids.length && (await run(files.sql, [...files.ids, w.agentId])).length !== files.ids.length) {
      throw new ForbiddenError('Attachment unavailable')
    }
    // 等待附件行锁时网页可能已经完成绑定，在新语句快照内复核。
    if (files.ids.length && (await run('SELECT 1 FROM note_attachments WHERE attachment_id IN (' +
      files.ids.map(() => '?').join(',') + ') LIMIT 1', files.ids)).length) throw new ForbiddenError('Attachment unavailable')
    const result = receipt(await save(w))
    await run(auditSql, auditValues(w, w.resourceId ? 200 : 201, { write: w, result }))
    return { result, replayed: false }
  }))
}

// SQLite 事务不跨 await，执行器与台账由组合根注入。
export function sqliteAgentStore(run: (sql: string, params: Value[]) => Row[], transaction: <T>(fn: () => T) => T,
  save: (w: Write) => Receipt, ledger: () => Service[]) {
  return new SqlAgentStore(async (sql, args) => run(sql, args), async w => transaction(() => {
    const range = checkAccess(run(access, [w.agentId])[0])
    const old = replay(run(prior, [w.agentId, w.keyHash])[0], w)
    if (old) return { result: old, replayed: true }
    if (w.resourceId) checkTarget(w, run(target + ' AND ' + range.sql, [w.resourceId, ...range.args])[0])
    const files = staged(w, w.resourceId ? run(links, [w.resourceId]) : [], false)
    if (files.ids.length && run(files.sql, [...files.ids, w.agentId]).length !== files.ids.length) {
      throw new ForbiddenError('Attachment unavailable')
    }
    const result = receipt(save(w))
    run(auditSql, auditValues(w, w.resourceId ? 200 : 201, { write: w, result }))
    return { result, replayed: false }
  }), ledger)
}
