import type { SearchItem, SearchScope } from '../../../../shared/search.js'
import { redactSecrets } from '../../../secrets/crypto.js'
import { notePreviewLabels, t } from '../../../i18n.js'
import { noteHeading, noteSummary } from '../../../../shared/note-preview.js'
import type { Position, SearchFilter, SearchIndex } from '../domain/query.js'

type Row = Record<string, unknown>
type Execute = (sql: string, args: (string | number)[]) => Promise<readonly Row[]>
type Service = { id: string; name: string; summary: string }

function label(value: unknown) {
  return [...redactSecrets(value).replace(/\s+/g, ' ').trim()].slice(0, 96).join('')
}

function number(value: unknown) {
  const id = Number(value)
  if (!Number.isSafeInteger(id) || id < 1) throw new Error('Invalid search key')
  return id
}

// SQLite 服务沿用 JSON 台账。按 UTF-8 字节比较，与 PG 的 C 排序相同。
function ledgerPage(services: Service[], filter: SearchFilter, take: number, after?: Position): SearchItem[] {
  const fold = (s: string) => s.replace(/[A-Z]/g, c => c.toLowerCase())
  const term = 'term' in filter ? fold(filter.term) : ''
  const before = after?.kind === 'service' ? Buffer.from(after.id) : null
  return services.filter(s => 'id' in filter ? s.id === String(filter.id) :
    s.id !== filter.excludeId?.toString() && (!before || Buffer.compare(Buffer.from(s.id), before) < 0) &&
    [s.id, s.name, s.summary].some(field => fold(field).includes(term)))
    .sort((a, b) => Buffer.compare(Buffer.from(b.id), Buffer.from(a.id)))
    .slice(0, take).map(s => ({ kind: 'service', id: s.id, label: label(s.name) }))
}

/** 两个组合根注入各自的执行器。列、表、排序全部固定，搜索词和游标只作绑定参数。 */
export class SqlSearchIndex implements SearchIndex {
  constructor(private dialect: 'pg' | 'sqlite', private execute: Execute, private ledger?: () => Service[]) {}

  async find(scope: SearchScope, filter: SearchFilter, take: number, after?: Position): Promise<SearchItem[]> {
    const pg = this.dialect === 'pg'
    const binary = pg ? ' COLLATE "C"' : ''
    const pattern = 'term' in filter ? '%' + filter.term.replace(/[!%_]/g, '!$&') + '%' : ''
    const page = (columns: string, source: string, fields: string[], keys: string[],
      values: (number | string)[], where = 'TRUE', count = take) => {
      const args: (number | string)[] = []
      function bind(value: number | string) {
        args.push(value)
        return pg ? '$' + args.length : '?'
      }
      const match = 'id' in filter ? `${keys[0]} = ${bind(filter.id)}` : fields.map(field =>
        `${field}${binary} ${pg ? 'ILIKE' : 'LIKE'} ${bind(pattern)} ESCAPE '!'`).join(' OR ')
      const exclude = 'term' in filter && filter.excludeId ? ` AND ${keys[0]} <> ${bind(filter.excludeId)}` : ''
      const seek = values.length ? ` AND (${keys.join(',')}) < (${values.map(bind).join(',')})` : ''
      return this.execute(`SELECT ${columns} FROM ${source} WHERE ${where} AND (${match})${exclude}${seek}
        ORDER BY ${keys.map(k => k + ' DESC').join(',')} LIMIT ${bind(count)}`, args)
    }

    const ids = after && after.kind !== 'mail' ? [after.id] : []
    switch (scope) {
      case 'notes': {
        // 全局统一搜索必须检索全部未归档便签（含 project_only），并附带所属项目信息。
        const rows = await page('id, content AS title, scope', 'notes', ['content'], ['id'], ids, 'NOT archived')
        const noteIds = rows.map(r => number(r.id))
        const projMap = new Map<number, Array<{ id: number; name: string; archived: boolean }>>()
        if (noteIds.length) {
          const ph = noteIds.map((_, i) => (pg ? '$' + (i + 1) : '?')).join(',')
          const pRows = await this.execute(
            `SELECT pl.resource_id, p.id, p.name, p.archived
             FROM project_links pl
             JOIN projects p ON p.id = pl.project_id
             WHERE pl.kind = 'note' AND pl.resource_id IN (${ph})
             ORDER BY p.id ASC`,
            noteIds.map(String),
          )
          for (const pr of pRows) {
            const nid = number(pr.resource_id)
            const arr = projMap.get(nid) ?? []
            arr.push({ id: number(pr.id), name: label(pr.name), archived: !!pr.archived })
            projMap.set(nid, arr)
          }
        }
        return rows.map(r => {
          const id = number(r.id)
          const projects = projMap.get(id)
          const noteScope = r.scope === 'project_only' ? 'project_only' as const : 'normal' as const
          // 搜索命中仍按正文检索，但展示标签只给安全标题 + 脱敏摘要，未命名显示「无标题」。
          const raw = String(r.title ?? '')
          const labels = notePreviewLabels()
          const heading = noteHeading(raw, undefined, labels)
          const summary = noteSummary(raw, 60, labels)
          const safe = [heading || t('无标题'), summary && summary !== heading ? summary : ''].filter(Boolean).join(' · ')
          return {
            kind: 'note' as const,
            id,
            label: safe.slice(0, 96),
            noteScope,
            ...(projects?.length ? { projects } : {}),
          }
        })
      }
      case 'assets': {
        const rows = await page('id, name', 'assets', ['name', 'vendor', 'location', 'serial'], ['id'], ids)
        return rows.map(r => ({ kind: 'asset', id: number(r.id), label: label(r.name) }))
      }
      case 'services': {
        if (this.ledger) return ledgerPage(this.ledger(), filter, take, after)
        const rows = await page('id, name', 'services', ['id', 'name', 'summary'], ['id' + binary], ids)
        return rows.map(r => ({ kind: 'service', id: String(r.id), label: label(r.name) }))
      }
      case 'monitoring': {
        // 两段键集，观测项耗尽后再查故障，不做跨表全量合并排序。
        const results: SearchItem[] = []
        const kind = 'id' in filter ? filter.kind : undefined
        if (after?.kind !== 'incident' && kind !== 'incident') {
          const rows = await page('id, name', 'monitors', ['name', 'group_name'], ['id'], ids)
          for (const r of rows) results.push({ kind: 'monitor', id: number(r.id), label: label(r.name) })
        }
        if (results.length < take && kind !== 'monitor') {
          const rows = await page('i.id, i.monitor_id, m.name', 'incidents i LEFT JOIN monitors m ON m.id=i.monitor_id',
            ['m.name', 'i.kind', 'CAST(i.id AS TEXT)'], ['i.id'], after?.kind === 'incident' ? ids : [],
            'TRUE', take - results.length)
          for (const r of rows) results.push({
            kind: 'incident', id: number(r.id), monitorId: number(r.monitor_id), label: label(r.name),
          })
        }
        return results
      }
      case 'tasks': {
        const rows = await page('t.id,t.title,t.status,p.id AS project_id,p.name',
          'tasks t LEFT JOIN projects p ON p.id=t.project_id', ['t.title', 't.description'], ['t.id'], ids)
        return rows.map(r => ({ kind: 'task', id: number(r.id), label: label(r.title), status: String(r.status),
          ...(r.project_id ? { project: { id: number(r.project_id), name: label(r.name) } } : {}) }))
      }
      case 'inbox': {
        const rows = await page('id,title,status', 'inbox_items', ['title', 'content'], ['id'], ids)
        return rows.map(r => ({ kind: 'inbox', id: number(r.id), label: label(r.title), status: String(r.status) }))
      }
      case 'projects': {
        const rows = await page('id,name,archived', 'projects', ['name', 'description'], ['id'], ids)
        return rows.map(r => ({ kind: 'project', id: number(r.id), label: label(r.name), archived: !!r.archived }))
      }
      case 'mail': {
        const key = after?.kind === 'mail' ? [after.accountId, after.folder, after.uid] : []
        const rows = await page('m.account_id, m.folder, m.uid, m.subject',
          'mail_messages m JOIN mail_accounts a ON a.id=m.account_id',
          ['m.subject', 'm.from_name', 'm.from_addr', 'm.snippet'], ['m.account_id', 'm.folder' + binary, 'm.uid'],
          key, 'a.enabled')
        return rows.map(r => ({ kind: 'mail', accountId: number(r.account_id), folder: String(r.folder),
          uid: number(r.uid), label: label(r.subject) }))
      }
    }
  }
}
