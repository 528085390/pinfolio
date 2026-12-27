import type { QueryExecutor, UnitOfWork } from '../../../shared/domain/unit-of-work.js'
import { ConflictError, ForbiddenError, NotFoundError, UnauthorizedError } from '../../../shared/domain/errors.js'
import { redactSecrets } from '../../../secrets/crypto.js'
import { shanghaiDay } from '../../../../shared/expiry.js'
import { monitorBucket } from '../../../../shared/monitor-status.js'
import { summarizeWatch } from '../../monitoring/domain/push-watch.js'
import { attachmentIdsIn } from '../../notes/domain/attachments.js'
import { authorize, positive, replay, scopes, type Agent, type AgentStore, type Action, type Audit, type Grant,
  type Page, type Query, type Receipt, type Row, type Write } from '../domain/agent.js'

type Value = string | number | null
type Execute = (sql: string, params: Value[]) => Promise<readonly Row[]>
type Service = { id: string; name: string }
const iso = (v: unknown) => new Date(v as string | number).toISOString()
const millis = (v: unknown) => v === null ? null : Number(v)
const label = (v: unknown) => redactSecrets(v).slice(0, 160)
function identity(row: Row) {
  const stored = String(row.scopes).split(',')
  const noteIds = stored.filter(s => /^note:[1-9][0-9]*$/.test(s)).map(s => positive(s.slice(5)))
  return { noteIds: stored.includes('note:*') ? '*' as const : noteIds, id: positive(row.id), scopes: scopes.filter(s => stored.includes(s)),
    expiresAt: Number(row.expires_at), revokedAt: millis(row.revoked_at) }
}

// ID 仅由正整数校验后的白名单和签发回执决定。内容中出现某个 ID 不授予权限。
function visible(agent: Agent) {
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
    return (await this.run('UPDATE agent_tokens SET revoked_at=COALESCE(revoked_at,?) WHERE id=? RETURNING id',
      [Date.now(), id])).length > 0
  }

  async list({ limit, cursor }: Page, audit: boolean, id?: number) {
    const fields = audit
      ? 'id,agent_id,action,resource_id,occurred_at,status,request_id,note_version FROM agent_audit'
      : 'id,name,description,scopes,created_at,expires_at,revoked_at,last_used_at FROM agent_tokens'
    const rows = await this.run(`SELECT ${fields} WHERE TRUE${cursor ? ' AND id < ?' : ''}
      ${id ? audit ? ' AND agent_id = ?' : ' AND id = ?' : ''} ORDER BY id DESC LIMIT ?`,
      [...(cursor ? [cursor] : []), ...(id ? [id] : []), limit + 1])
    return rows.map(r => audit ? { id: positive(r.id), agentId: positive(r.agent_id), action: r.action,
      resourceId: r.resource_id === null ? null : positive(r.resource_id), status: r.status, requestId: r.request_id,
      occurredAt: Number(r.occurred_at), version: r.note_version } : { ...identity(r), name: r.name,
      description: r.description, createdAt: Number(r.created_at), lastUsedAt: millis(r.last_used_at) })
  }

  async audit(call: Audit, status: number) {
    await this.run(auditSql, auditValues(call, status))
  }

  async read(action: Action, { q, limit, cursor, days }: Query, agent: Agent) {
    const take = limit + 1
    const pg = !this.ledger
    const pattern = '%' + q.replace(/[!%_]/g, '!$&') + '%'
    const match = (field: string) => `${field} ${pg ? 'ILIKE' : 'LIKE'} ? ESCAPE '!'`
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
      // SQL 先缩小候选集，脱敏后再匹配。避免用命中与否推测已隐藏的值。
      const range = visible(agent)
      const results: Row[] = []
      const needle = q.toLowerCase()
      let before = cursor
      while (results.length < take) {
        const rows = await this.run(`SELECT id,content,version,updated_at FROM notes WHERE NOT archived
          AND ${range.sql} AND ${match('content')}${before ? ' AND id < ?' : ''} ORDER BY id DESC LIMIT ?`,
          [...range.args, pattern, ...(before ? [before] : []), take])
        for (const r of rows) {
          const text = redactSecrets(r.content)
          const content = text.slice(0, 16000)
          if (content.toLowerCase().includes(needle)) results.push({ id: positive(r.id), content,
            truncated: text.length > content.length, updatedAt: iso(r.updated_at), version: r.version })
        }
        if (rows.length < take) break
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

const auditSql = `INSERT INTO agent_audit(agent_id,action,resource_id,occurred_at,status,request_id,
  key_hash,input_hash,note_version,note_updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`
function auditValues(call: Audit, status: number, saved?: { write: Write; result: Receipt }): Value[] {
  return [call.agentId, call.action, saved?.result.id ?? call.resourceId ?? null, Date.now(), status, call.requestId,
    saved?.write.keyHash ?? null, saved?.write.inputHash ?? null, saved?.result.version ?? null, saved?.result.updatedAt ?? null]
}

const access = 'SELECT id,scopes,expires_at,revoked_at FROM agent_tokens WHERE id=?'
const prior = 'SELECT resource_id,input_hash,note_version,note_updated_at FROM agent_audit WHERE agent_id=? AND key_hash=?'
const target = `SELECT content,version,
  EXISTS(SELECT 1 FROM note_attachments WHERE note_id=notes.id) AS linked
  FROM notes WHERE id=? AND NOT archived`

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
  if (row.linked || attachmentIdsIn(text).length || text.length > 16000 || redactSecrets(text) !== text) throw new ForbiddenError()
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
    const result = receipt(save(w))
    run(auditSql, auditValues(w, w.resourceId ? 200 : 201, { write: w, result }))
    return { result, replayed: false }
  }), ledger)
}
