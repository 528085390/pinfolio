import { createContext, useContext, useEffect, useState } from 'react'
import type { Kind, Resource, ResourceRef, Relation, RelationPage } from '../../shared/relations'
import { request } from '../lib/api'
import { t } from '../lib/i18n'
import { kindLabel, statusLabel } from '../pages/ProjectPicker'
import '../styles/relations.css'

export const OpenResource = createContext<(resource: Resource) => void>(() => {})

function name(kind: Kind) {
  if (kind === 'project') return t('项目')
  if (kind === 'event') return t('事件')
  if (kind === 'inbox') return t('收件箱')
  return kindLabel(kind)
}

function state({ stableRef: { kind }, status, archived }: Resource) {
  if (archived) return t('已归档')
  if (kind === 'event' || kind === 'inbox') return status
  return kind === 'project' ? t('可用') : statusLabel(kind, status)
}

function groups() {
  return {
    membership: t('项目归属'), source: t('任务来源'), result: t('任务成果'), dependency: t('任务依赖'),
    inventory: t('资产关联'), deployment: t('部署关系'), monitoring: t('观测配置'),
    eventTask: t('事件关联任务'), eventSource: t('事件来源'),
  }
}

function List({ root }: { root: ResourceRef }) {
  const open = useContext(OpenResource)
  const [page, setPage] = useState<RelationPage>()
  const [cursor, more] = useState('')
  const [epoch, retry] = useState(0)
  const [failed, fail] = useState(false)
  const [loading, busy] = useState(true)
  useEffect(() => {
    const abort = new AbortController()
    busy(true)
    fail(false)
    const query = new URLSearchParams({ kind: root.kind, id: String(root.id) })
    if (cursor) query.set('cursor',cursor)
    request<RelationPage>('/relations?' + query, { signal: abort.signal }).then(data => {
      if (!abort.signal.aborted) setPage(prev => cursor && prev ? { ...data, items: prev.items.concat(data.items) } : data)
    }).catch(() => { if (!abort.signal.aborted) fail(true) })
      .finally(() => { if (!abort.signal.aborted) busy(false) })
    return () => abort.abort()
  }, [root.kind, root.id, cursor, epoch])
  return <div className="rel-list">
    {Object.entries(groups()).map(([type,label]) => {
      const rows = page?.items.filter(i => i.relationship === type)
      if (!rows?.length) return null
      return <div key={type}><strong>{label}</strong>
        {rows.map(row => {
          const { kind, id } = row.stableRef
          const missing = row.title === null
          return <div className="rel-row" key={row.direction + kind + id}>
            <button type="button" disabled={missing} onClick={() => open(row)}>
              {row.direction === 'in' ? '←' : '→'} {name(kind)} #{id} · {missing ? t('已失效') : row.title}
              {!missing && <small> · {state(row)}</small>}
            </button>
            <small>{t('管理入口')} · {name(row.source.kind)} #{row.source.id}</small>
          </div>
        })}
      </div>
    })}
    {!page?.items.length && !loading && !failed && <span>{t('暂无关联')}</span>}
    {loading && <span role="status">{t('加载中…')}</span>}
    {!loading && (failed || page?.nextCursor) && <button type="button" className="btn btn-sm"
      onClick={() => failed ? retry(v => v+1) : more(page!.nextCursor!)}>{failed ? t('加载失败，重试') : t('加载更多')}</button>}
  </div>
}

function Panel({ root }: { root: ResourceRef }) {
  const [expanded, expand] = useState(false)
  return <details className="rel-panel" onDoubleClick={e => e.stopPropagation()}
    onToggle={e => expand(e.currentTarget.open)}>
    <summary>{t('关联与被引用')}</summary>
    {expanded && <List root={root} />}
  </details>
}

export function Relations(root: ResourceRef) {
  return <Panel key={root.kind + ':' + root.id} root={root} />
}
