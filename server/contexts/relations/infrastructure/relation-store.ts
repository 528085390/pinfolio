import type { UnitOfWork } from '../../../shared/domain/unit-of-work.js'
import { authorize, type Agent, type Scope } from '../../identity/domain/agent.js'
import { identity, visible, taskRange } from '../../identity/infrastructure/agent-store.js'
import { ConflictError, UnauthorizedError, NotFoundError } from '../../../shared/domain/errors.js'
import { redactSecrets } from '../../../secrets/crypto.js'
import { notePreviewLabels, t } from '../../../i18n.js'
import { noteHeading } from '../../../../shared/note-preview.js'
import { key, resource, type Command, type Receipt, type Result, type CandidateFilter, type Filter, type RelationStore } from '../domain/relation.js'
import type { Resource, ResourceRef, Relation, RelationPage, ManualEdge, ManualType } from '../../../../shared/relations.js'
import { load, q, type Catalog, type Reader, type Snapshot, type Steps, type Statement } from './sources.js'

const unavailable = () => new NotFoundError('Resource unavailable')
const label = (text: unknown) => redactSecrets(String(text ?? '').slice(0, 400)).split(/\r?\n/)[0].slice(0,160)
const fields = {
  note: ['notes','content',"CASE WHEN done THEN 'done' ELSE 'active' END",'archived'],
  task: ['tasks','title','status'],
  project: ['projects','name',"'available'",'archived'],
  asset: ['assets','name','status'],
  monitor: ['monitors','name',"CASE WHEN active THEN 'enabled' ELSE 'disabled' END"],
  event: ['domain_events','summary','severity'],
  inbox: ['inbox_items','title','status'],
} as const

// 主机没有对应的机器读权限。事件与事件中心沿用相同的来源权限交集。
function range(kind: keyof typeof fields, agent: Agent) {
  if (kind === 'note') {
    const allowed = visible(agent)
    return { sql: 'NOT archived AND ' + allowed.sql, args: allowed.args }
  }
  if (kind === 'project') {
    const ids = agent.projectIds
    return { sql: ids === '*' ? 'NOT archived' : ids.length
      ? 'NOT archived AND id IN (' + ids.map(() => '?').join(',') + ')' : 'FALSE', args: ids === '*' ? [] : ids }
  }
  if (kind === 'task') return taskRange(agent)
  if (kind === 'inbox') return { sql: 'space_key=?', args: ['agent:' + agent.id] }
  if (kind === 'event') {
    const clauses = ['FALSE']
    if (agent.scopes.includes('monitors:read')) clauses.push("source='monitor'")
    if (agent.scopes.includes('assets:read')) clauses.push("source='asset'")
    if (agent.scopes.includes('tasks:read')) {
      const tasks = taskRange(agent)
      clauses.push("(source='task' AND EXISTS(SELECT 1 FROM tasks WHERE CAST(tasks.id AS TEXT)=domain_events.resource_id AND " + tasks.sql + '))')
      return { sql: clauses.join(' OR '), args: tasks.args }
    }
    return { sql: clauses.join(' OR '), args: [] }
  }
  return { sql: 'TRUE', args: [] }
}

// 批量按种类取必要字段，正文只读标题片段。服务和主机保留字符串键。
function* resolve(refs: ResourceRef[], snapshot: Snapshot, agent?: Agent): Steps<Map<string,Resource>> {
  const out = new Map<string,Resource>()
  for (const kind of new Set(refs.map(r => r.kind))) {
    const scope = kind === 'inbox' ? 'inbox:read' : kind + 's:read'
    if (agent && (kind === 'host' || !agent.scopes.includes(scope as Scope))) continue
    const ids = new Set(refs.filter(r => r.kind === kind).map(r => r.id))
    if (kind === 'service' || kind === 'host') {
      const data = yield* load(snapshot, kind === 'host')
      for (const s of kind === 'host' ? data.servers : data.services) {
        if (ids.has(s.id)) out.set(kind + ':' + s.id, { stableRef: { kind,id: s.id }, title: label(s.name),
          status: 'available', ledgerOnly: kind === 'host' })
      }
      if (kind === 'host') for (const h of snapshot.hosts!) {
        if (ids.has(h.id)) out.set(kind + ':' + h.id, { stableRef: { kind,id: h.id }, title: label(h.label), status: 'available' })
      }
      continue
    }
    const [table,title,state,archived] = fields[kind]
    const auth = agent ? range(kind,agent) : { sql: 'TRUE', args: [] }
    const rows = yield q(`SELECT id,${title} AS label,${state} AS state,${archived ?? 'FALSE'} AS archived
      FROM ${table} WHERE id IN (${[...ids].map(() => '?').join(',')}) AND (${auth.sql})`, ...ids, ...auth.args)
    for (const row of rows) {
      const stableRef = { kind, id: Number(row.id) }
      const title = kind === 'note' ? (noteHeading(String(row.label ?? ''), undefined, notePreviewLabels()) || t('无标题')) : label(row.label)
      out.set(key(stableRef), { stableRef, title, status: String(row.state), archived: Boolean(row.archived) })
    }
  }
  return out
}

function manual(row: Record<string, unknown>): ManualEdge {
  return {
    id: Number(row.id), version: Number(row.version), createdBy: 'owner', origin: 'manual',
    fromRef: resource({ kind: row.from_kind, id: row.from_id }), toRef: resource({ kind: row.to_kind, id: row.to_id }),
    relationType: row.relation_type as ManualType, createdAt: new Date(row.created_at as string).toISOString(),
  }
}

function* mutate(command: Command, snapshot: Snapshot, receipt?: Receipt): Steps<Result> {
  if (receipt) {
    const [prior] = yield q('SELECT input_hash,result FROM relation_receipts WHERE key_hash=?', receipt.keyHash)
    if (prior) {
      if (prior.input_hash !== receipt.inputHash) throw new ConflictError('Key already used')
      return JSON.parse(String(prior.result))
    }
  }
  let result: Result
  if ('id' in command) {
    const deleted = yield q('DELETE FROM resource_relations WHERE id=? AND version=? RETURNING id',command.id,command.version)
    if (!deleted.length) {
      if ((yield q('SELECT id FROM resource_relations WHERE id=?',command.id)).length) throw new ConflictError('Version conflict')
      throw unavailable()
    }
    result = { ok: true }
  } else {
    const { fromRef: a, toRef: b, relationType } = command
    if ((yield* resolve([a,b],snapshot)).size !== 2) throw unavailable()
    const params = [a.kind,String(a.id),b.kind,String(b.id),relationType]
    const [inserted] = yield q(`INSERT INTO resource_relations(from_kind,from_id,to_kind,to_id,relation_type,created_at)
      VALUES (?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING *`, ...params,new Date().toISOString())
    const row = inserted ?? (yield q(`SELECT * FROM resource_relations WHERE from_kind=? AND from_id=?
      AND to_kind=? AND to_id=? AND relation_type=?`, ...params))[0]
    if (!row || row.invalid_from || row.invalid_to) throw new ConflictError('Remove invalid relation first')
    result = manual(row)
  }
  if (receipt) yield q('INSERT INTO relation_receipts(key_hash,input_hash,result) VALUES (?,?,?)',
    receipt.keyHash,receipt.inputHash,JSON.stringify(result))
  return result
}

// 台账和主机可复用字符串 ID。只在源写入时标失效，预览没有副作用。
function* invalidate(snapshot: Snapshot): Steps<void> {
  for (const side of ['from','to']) {
    const rows = yield q(`SELECT DISTINCT ${side}_kind AS kind,${side}_id AS id FROM resource_relations
      WHERE ${side}_kind IN ('service','host') AND invalid_${side}=0`)
    const refs = rows.map(resource)
    const valid = yield* resolve(refs,snapshot)
    for (const ref of refs) if (!valid.has(key(ref)))
      yield q(`UPDATE resource_relations SET invalid_${side}=1,version=version+1 WHERE ${side}_kind=? AND ${side}_id=?`,
        ref.kind,ref.id)
  }
}

function* candidates({ kind, cursor, term }: CandidateFilter, snapshot: Snapshot) {
  const size = 20
  let refs: ResourceRef[]
  if (kind === 'host' || kind === 'service') {
    const data = yield* load(snapshot,kind === 'host')
    const options = new Map<string,string>()
    if (kind === 'host') {
      for (const s of data.servers) options.set(s.id,s.name)
      for (const h of snapshot.hosts!) options.set(h.id,h.label)
    } else for (const s of data.services) options.set(s.id,s.name + ' ' + s.summary)
    refs = [...options].filter(([id,name]) => id.toLowerCase().includes(term) || name.toLowerCase().includes(term))
      .slice(cursor,cursor+size+1).map(([id]) => ({ kind,id }))
  } else {
    const [table,display] = fields[kind]
    const text = kind === 'note' ? 'content' : kind === 'task' ? "title || ' ' || description" : display
    const pattern = '%' + term.replace(/[!%_]/g, '!$&') + '%'
    const rows: readonly Record<string,unknown>[] = yield q(`SELECT id FROM ${table}
      WHERE lower(${text}) LIKE ? ESCAPE '!' OR CAST(id AS TEXT) LIKE ? ESCAPE '!'
      ORDER BY id DESC LIMIT ? OFFSET ?`, pattern,pattern,size+1,cursor)
    refs = rows.map(row => ({ kind,id: Number(row.id) }))
  }
  const page = refs.slice(0,size)
  const found = yield* resolve(page,snapshot)
  const items = page.map(ref => {
    const item = found.get(key(ref))!
    if (ref.kind !== 'service') return item
    const summary = snapshot.ledger!.services.find(s => s.id === ref.id)?.summary
    const hosts = snapshot.ledger!.deploys.filter(d => d.service === ref.id).map(d => d.server)
    const context = [summary, ...hosts].filter(Boolean).join(' · ')
    return context ? { ...item, context: label(context) } : item
  })
  return { items, nextCursor: refs.length > size ? String(cursor + size) : null }
}

function* list({ root, limit, direction, cursor, agentId }: Filter, readers: Reader[], snapshot: Snapshot): Steps<RelationPage> {
  let agent: Agent | undefined
  if (agentId !== undefined) {
    const [row] = yield q('SELECT id,scopes,expires_at,revoked_at FROM agent_tokens WHERE id=?',agentId)
    if (!row) throw new UnauthorizedError()
    agent = identity(row)
    authorize(agent,'relations:read')
  }
  if (!(yield* resolve([root], snapshot, agent)).size) throw unavailable()
  const unique = new Map<string,Relation>()
  for (const read of readers) {
    for (const edge of yield* read(root, snapshot)) {
      const outgoing = key(root) === key(edge.from)
      const stableRef = outgoing ? edge.to : edge.from
      if ((!outgoing && key(root) !== key(edge.to)) || key(stableRef) === key(root)) continue
      const dir = outgoing ? 'out' : 'in'
      if (direction !== 'both' && direction !== dir) continue
      unique.set([edge.type,dir,key(stableRef)].join('/'), {
        relationship: edge.type, direction: dir, stableRef, source: edge.source, title: null, status: 'unavailable',
      })
    }
  }
  const invalid = new Set<number>()
  for (const row of yield q(`SELECT * FROM resource_relations WHERE (from_kind=? AND from_id=?)
    OR (to_kind=? AND to_id=?)`, root.kind,String(root.id),root.kind,String(root.id))) {
    const edge = manual(row)
    const outgoing = key(edge.fromRef) === key(root)
    if (outgoing ? row.invalid_from : row.invalid_to) continue
    const dir = edge.relationType === 'related' ? 'both' : outgoing ? 'out' : 'in'
    if (direction !== 'both' && dir !== 'both' && dir !== direction) continue
    if (outgoing ? row.invalid_to : row.invalid_from) invalid.add(edge.id)
    const stableRef = outgoing ? edge.toRef : edge.fromRef
    unique.set([edge.relationType,dir,key(stableRef)].join('/'), {
      edge, relationship: edge.relationType, source: edge.fromRef, stableRef, direction: dir, title: null, status: 'unavailable',
    })
  }
  const ordered = [...unique.keys()].sort()
  if (agent) {
    // 仅以可见边累计偏移。额外读取一条可见边才产生下一页，不返回全局递增边 ID。
    const items: Relation[] = []
    let seen = 0
    for (let offset = 0; offset < ordered.length; offset += 50) {
      const batch = ordered.slice(offset,offset+50).map(k => unique.get(k)!)
        .filter(i => !i.edge || !invalid.has(i.edge.id))
      const targets = yield* resolve(batch.map(i => i.stableRef), snapshot, agent)
      for (const { edge, ...item } of batch) {
        const target = targets.get(key(item.stableRef))
        if (!target || seen++ < cursor) continue
        if (items.length === limit) return { items, nextCursor: String(cursor + limit) }
        items.push({ ...item, ...target })
      }
    }
    return { items, nextCursor: null }
  }
  const items = ordered.slice(cursor,cursor + limit).map(k => unique.get(k)!)
  const targets = yield* resolve(items.map(i => i.stableRef), snapshot)
  return { items: items.map(i => i.edge && invalid.has(i.edge.id) ? i : ({ ...i, ...targets.get(key(i.stableRef)) })),
    nextCursor: ordered.length > cursor + limit ? String(cursor + limit) : null }
}

type Run = <T>(fn: (snapshot: Snapshot) => Steps<T>, write: boolean) => Promise<T>
function store(run: Run, readers: Reader[]): RelationStore {
  return {
    list: filter => run(snapshot => list(filter, readers, snapshot), false),
    candidates: filter => run(snapshot => candidates(filter,snapshot),false),
    mutate: (command, receipt) => run(snapshot => mutate(command,snapshot,receipt),true),
    invalidate: () => run(invalidate,true),
  }
}

export function sqliteRelations(exec: (sql: string, args: Statement['args']) => readonly Record<string,unknown>[],
  transaction: <T>(fn: () => T) => T, readers: Reader[], catalog: Catalog) {
  return store(async (fn, write) => {
    const run = () => {
      const snapshot: Snapshot = {}
      const steps = fn(snapshot)
      let step = steps.next()
      while (!step.done) {
        const op = step.value
        if ('load' in op) {
          if (op.load === 'ledger') snapshot.ledger = catalog.ledger()
          else snapshot.hosts = catalog.hosts()
          step = steps.next([])
        } else step = steps.next(exec(op.sql, op.args))
      }
      return step.value
    }
    return write ? transaction(run) : run()
  }, readers)
}

export function pgRelations(uow: UnitOfWork, readers: Reader[], catalog: {
  ledger: () => Promise<ReturnType<Catalog['ledger']>>
  hosts: () => Promise<ReturnType<Catalog['hosts']>>
}) {
  return store((fn, write) => uow.withTransaction(async tx => {
    if (write) await tx.query("SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext('resource_relations'))")
    const snapshot: Snapshot = {}
    const steps = fn(snapshot)
    let step = steps.next()
    while (!step.done) {
      const op = step.value
      if ('load' in op) {
        if (op.load === 'ledger') snapshot.ledger = await catalog.ledger()
        else snapshot.hosts = await catalog.hosts()
        step = steps.next([])
      } else {
        let i = 0
        step = steps.next((await tx.query(op.sql.replace(/\?/g, () => '$' + ++i), op.args)).rows)
      }
    }
    return step.value
  }, { isolationLevel: write ? 'read committed' : 'repeatable read' }), readers)
}
