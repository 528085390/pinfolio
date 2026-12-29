import type { QueryExecutor, UnitOfWork } from '../../../shared/domain/unit-of-work.js'
import { NotFoundError } from '../../../shared/domain/errors.js'
import { redactSecrets } from '../../../secrets/crypto.js'
import { key, type Filter, type RelationStore } from '../domain/relation.js'
import type { Resource, ResourceRef, Relation, RelationPage, Kind } from '../../../../shared/relations.js'
import { load, q, type Catalog, type Reader, type Snapshot, type Steps, type Statement } from './sources.js'

const unavailable = () => new NotFoundError('Resource unavailable')
const label = (text: unknown) => redactSecrets(String(text ?? '').slice(0, 400)).split(/\r?\n/)[0].slice(0,160)
const fields = {
  note: ['notes','substr(content,1,400)',"CASE WHEN done THEN 'done' ELSE 'active' END",'archived'],
  task: ['tasks','title','status'],
  project: ['projects','name',"'available'",'archived'],
  asset: ['assets','name','status'],
  monitor: ['monitors','name',"CASE WHEN active THEN 'enabled' ELSE 'disabled' END"],
  event: ['domain_events','summary','severity'],
  inbox: ['inbox_items','title','status'],
} as const

// 批量按种类取必要字段，正文只读标题片段。服务和主机保留字符串键。
function* resolve(refs: ResourceRef[], snapshot: Snapshot): Steps<Map<string,Resource>> {
  const out = new Map<string,Resource>()
  for (const kind of new Set(refs.map(r => r.kind))) {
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
    const rows = yield q(`SELECT id,${title} AS label,${state} AS state,${archived ?? 'FALSE'} AS archived
      FROM ${table} WHERE id IN (${[...ids].map(() => '?').join(',')})`, ...ids)
    for (const row of rows) {
      const stableRef = { kind, id: Number(row.id) }
      out.set(key(stableRef), { stableRef, title: label(row.label), status: String(row.state), archived: Boolean(row.archived) })
    }
  }
  return out
}

function* list({ root, limit, direction, cursor }: Filter, readers: Reader[], snapshot: Snapshot): Steps<RelationPage> {
  if (!(yield* resolve([root], snapshot)).size) throw unavailable()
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
  const ordered = [...unique.keys()].sort()
  const items = ordered.slice(cursor,cursor + limit).map(k => unique.get(k)!)
  const targets = yield* resolve(items.map(i => i.stableRef), snapshot)
  return { items: items.map(i => ({ ...i, ...targets.get(key(i.stableRef)) })),
    nextCursor: ordered.length > cursor + limit ? String(cursor + limit) : null }
}

type Run = <T>(fn: (snapshot: Snapshot) => Steps<T>, write: boolean) => Promise<T>
function store(run: Run, readers: Reader[]): RelationStore {
  return { list: filter => run(snapshot => list(filter, readers, snapshot), false) }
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
