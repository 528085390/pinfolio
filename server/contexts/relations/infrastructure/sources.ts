import type { Kind, Projection, ResourceRef } from '../../../../shared/relations.js'
import type { ServicesData } from '../../services/domain/model.js'
import { key, resource } from '../domain/relation.js'

type Row = Record<string, unknown>
type Value = string | number
export type Statement = { sql: string; args: Value[] }
export type Steps<T> = Generator<Statement | { load: 'ledger' | 'hosts' }, T, readonly Row[]>
export const q = (sql: string, ...args: Value[]): Statement => ({ sql, args })
type Hosts = { id: string; label: string; monitors?: number[] }[]
export type Catalog = { ledger: () => ServicesData; hosts: () => Hosts }
export type Edge = { from: ResourceRef; to: ResourceRef; type: Projection; source: ResourceRef }
// PG 与 SQLite 按请求复用台账，绝不触发轮询或试测。
export type Snapshot = { ledger?: ServicesData; hosts?: Hosts }
export function* load(snapshot: Snapshot, hosts = false): Steps<ServicesData> {
  if (!snapshot.ledger) yield { load: 'ledger' }
  if (hosts && !snapshot.hosts) yield { load: 'hosts' }
  return snapshot.ledger!
}
export type Reader = (root: ResourceRef, catalog: Snapshot) => Steps<Edge[]>

// 只取一跳。每个源只读自身的列，管理入口始终指向维护这条关系的记录。
export function* workflow(root: ResourceRef): Steps<Edge[]> {
  const edges: Edge[] = []
  const { kind, id } = root
  const add = (from: ResourceRef, to: ResourceRef, type: Projection, source = from) =>
    edges.push({ from, to, type, source })
  const ref = (kind: unknown, id: unknown) => resource({ kind, id })
  const rows = kind === 'project'
    ? yield q('SELECT project_id,kind,resource_id FROM project_links WHERE project_id=?', id)
    : yield q('SELECT project_id,kind,resource_id FROM project_links WHERE kind=? AND resource_id=?', kind, String(id))
  for (const row of rows) add(ref('project', row.project_id), ref(row.kind, row.resource_id), 'membership')

  if (kind === 'task' || kind === 'note' || kind === 'inbox' || kind === 'project') {
    const tasks = yield q('SELECT id,source_kind,source_id,result_note_id,project_id FROM tasks WHERE ' +
      (kind === 'task' ? 'id=?' : kind === 'project' ? 'project_id=?' :
        "source_kind=? AND source_id=?" + (kind === 'note' ? ' OR result_note_id=?' : '')),
      ...((kind === 'task' || kind === 'project') ? [id] : kind === 'note' ? [kind,id,id] : [kind,id]))
    for (const t of tasks) {
      const task = ref('task', t.id)
      if (t.source_id && (t.source_kind === 'note' || t.source_kind === 'inbox'))
        add(task, ref(t.source_kind, t.source_id), 'source')
      if (t.result_note_id) add(task, ref('note', t.result_note_id), 'result')
      if (t.project_id) add(ref('project', t.project_id), task, 'membership')
    }
  }
  if (kind === 'task') {
    for (const d of yield q('SELECT * FROM task_dependencies WHERE task_id=? OR depends_on_task_id=?', id,id))
      add(ref('task', d.task_id), ref('task', d.depends_on_task_id), 'dependency')
  }
  if (kind === 'task' || kind === 'event') {
    for (const l of yield q('SELECT event_id,task_id FROM event_task_links WHERE ' +
      (kind === 'event' ? 'event_id=?' : 'task_id=?'), id)) add(ref('event', l.event_id), ref('task', l.task_id), 'eventTask')
  }
  if (['event','monitor','host','asset','task'].includes(kind)) {
    const events = kind === 'event'
      ? yield q('SELECT id,resource_id,resource_kind FROM domain_events WHERE id=?', id)
      : yield q('SELECT id,resource_id,resource_kind FROM domain_events WHERE resource_kind=? AND resource_id=?', kind,String(id))
    for (const e of events) if (['monitor','host','asset','task'].includes(String(e.resource_kind)))
      add(ref('event', e.id), ref(e.resource_kind, e.resource_id), 'eventSource')
  }
  if (kind === 'inbox' || kind === 'note') {
    const converted = yield q("SELECT id,target_id FROM inbox_items WHERE target_kind='note' AND " +
      (kind === 'inbox' ? 'id=?' : 'target_id=?'),id)
    for (const item of converted) add(ref('note',item.target_id),ref('inbox',item.id),'capture',ref('inbox',item.id))
  }
  if (kind === 'asset' || kind === 'note') {
    for (const n of yield q('SELECT id,asset_id FROM notes WHERE ' + (kind === 'note' ? 'id=?' : 'asset_id=?'), id))
      if (n.asset_id) add(ref('note', n.id), ref('asset', n.asset_id), 'inventory')
  }
  return edges
}

export function* deployments(root: ResourceRef, catalog: Snapshot): Steps<Edge[]> {
  const edges: Edge[] = []
  if (!['host','service','asset','monitor'].includes(root.kind)) return edges
  const { services, servers, deploys } = yield* load(catalog, root.kind === 'host' || root.kind === 'monitor')
  function link(from: ResourceRef, to: ResourceRef, type: Projection) {
    if (key(from) === key(root) || key(to) === key(root)) edges.push({ from, to, type, source: from })
  }
  function bindings(from: ResourceRef, row: { monitorId?: number; assetId?: number }, ids?: number[]) {
    if (row.assetId) link(from, { kind: 'asset', id: row.assetId }, 'inventory')
    for (const id of [...ids ?? [], row.monitorId]) if (id) link(from, { kind: 'monitor', id }, 'monitoring')
  }
  for (const s of services) bindings({ kind: 'service', id: s.id }, s)
  for (const s of servers) bindings({ kind: 'host', id: s.id }, s, s.monitors)
  for (const d of deploys) {
    const service = { kind: 'service', id: d.service } as const
    link(service, { kind: 'host', id: d.server }, 'deployment')
    bindings(service, d, d.monitor)
  }
  // 只投影明确登记的资产键，不按同名推断主机。
  if (root.kind !== 'service') {
    const assets = root.kind === 'asset' ? yield q('SELECT id,custom FROM assets WHERE id=?',root.id)
      : yield q('SELECT id,custom FROM assets')
    for (const row of assets) {
      let custom = row.custom
      if (typeof custom === 'string') {
        try { custom = JSON.parse(custom) } catch { continue }
      }
      if (!custom || typeof custom !== 'object') continue
      const asset = { kind: 'asset', id: Number(row.id) } as const
      const { hostId,monitorIds } = custom as Record<string,unknown>
      if (typeof hostId === 'string' && hostId.trim()) link(asset, { kind: 'host', id: hostId }, 'inventory')
      if (Array.isArray(monitorIds)) bindings(asset, {}, monitorIds.map(Number).filter(n => n > 0 && Number.isSafeInteger(n)))
    }
  }
  if (root.kind === 'host' || root.kind === 'monitor')
    for (const h of catalog.hosts!) bindings({ kind: 'host', id: h.id }, {}, h.monitors)
  return edges
}
