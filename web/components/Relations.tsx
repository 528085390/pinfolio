import { createContext, useContext, useEffect, useState } from 'react'
import { kinds, manualTypes, type ManualType, type Kind, type Resource, type ResourceRef, type RelationPage } from '../../shared/relations'
import { request } from '../lib/api'
import { t } from '../lib/i18n'
import { Picker, kindLabel, statusLabel } from '../pages/ProjectPicker'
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
  if (kind === 'event' || kind === 'inbox') {
    const names: Record<string,string> = { info: t('信息'), warning: t('警告'), critical: t('严重'),
      pending: t('待整理'), converted: t('已转换'), dismissed: t('已忽略') }
    return names[status] ?? status
  }
  return kind === 'project' ? t('可用') : statusLabel(kind, status)
}

function groups() {
  return {
    related: t('双向关联'), documents: t('文档说明'), references: t('资源引用'),
    capture: t('收录'), membership: t('项目归属'), source: t('任务来源'), result: t('任务成果'), dependency: t('任务依赖'),
    inventory: t('资产关联'), deployment: t('部署关系'), monitoring: t('观测配置'),
    eventTask: t('事件关联任务'), eventSource: t('事件来源'),
  }
}

function Chooser({ root, saving, add }: {
  root: ResourceRef; saving: boolean
  add: (target: ResourceRef, type: ManualType, reverse: boolean) => void
}) {
  const [kind, choose] = useState<Kind>(root.kind === 'note' ? 'service' : 'note')
  const [target, select] = useState<Resource>()
  const [type, setType] = useState<ManualType>('related')
  const [reverse, flip] = useState(false)
  if (target) return <div className="rel-list">
    <strong>{name(target.stableRef.kind)} #{target.stableRef.id} · {target.title}</strong>
    <select className="input" disabled={saving} aria-label={t('关系类型')} value={type}
      onChange={e => { setType(e.target.value as ManualType); flip(false) }}>
      {manualTypes.map(k => <option key={k} value={k}>{groups()[k]}</option>)}
    </select>
    {type !== 'related' && <select className="input" disabled={saving} aria-label={t('关系方向')}
      value={Number(reverse)} onChange={e => flip(e.target.value === '1')}>
      <option value="0">{name(root.kind)} #{root.id} → {name(kind)} #{target.stableRef.id}</option>
      <option value="1">{name(kind)} #{target.stableRef.id} → {name(root.kind)} #{root.id}</option>
    </select>}
    <button type="button" className="btn btn-primary btn-sm" disabled={saving}
      onClick={() => add(target.stableRef,type,reverse)}>{t('确认关联')}</button>
    <button type="button" className="btn btn-sm" disabled={saving} onClick={() => select(undefined)}>{t('重选对象')}</button>
  </div>
  return <>
    <select className="input" aria-label={t('资源类型')} value={kind} onChange={e => choose(e.target.value as Kind)}>
      {kinds.map(k => <option key={k} value={k}>{name(k)}</option>)}
    </select>
    <Picker<Resource> key={kind} path={'/relations/candidates?kind=' + kind} label={t('搜索名称、ID 或片段')}
      option={r => ({ id: String(r.stableRef.id), label: name(kind) + ' #' + r.stableRef.id + ' · ' + state(r) + ' · ' + r.title +
        (r.context ? ' · ' + r.context : ''), resource: r })}
      confirm={t('选择对象')} exclude={root.kind === kind ? String(root.id) : undefined}
      link={async (_, option) => select(option.resource)} />
  </>
}

function List({ root }: { root: ResourceRef }) {
  const open = useContext(OpenResource)
  const [page, setPage] = useState<RelationPage>()
  const [cursor, more] = useState('')
  const [epoch, retry] = useState(0)
  const [failed, fail] = useState(false)
  const [loading, busy] = useState(true)
  const [choosing, choose] = useState(false)
  const [saving, save] = useState(false)
  const [notice, notify] = useState('')
  async function change(path: string, body: object, remove = false) {
    save(true)
    notify('')
    try {
      await request('/relations' + path, { method: remove ? 'DELETE' : 'POST',
        headers: { 'Idempotency-Key': crypto.randomUUID() }, body: JSON.stringify(body) })
      notify(remove ? t('关联已移除') : t('已关联'))
      choose(false)
      setPage(undefined)
      more('')
      retry(v => v + 1)
    } catch {
      notify(t('未确认更改，请刷新关联后核对。'))
    } finally { save(false) }
  }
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
    <div className="proj-form-inline">
      <button type="button" className="btn btn-sm" disabled={saving} onClick={() => { choose(!choosing); notify('') }}>
        {choosing ? t('取消') : t('关联资源')}</button>
      <button type="button" className="btn btn-sm" disabled={saving || loading}
        onClick={() => { setPage(undefined); more(''); retry(v => v+1); notify('') }}>{t('刷新关联')}</button>
    </div>
    {choosing && <Chooser root={root} saving={saving} add={(target, relationType, reverse) =>
      change('', { fromRef: reverse ? target : root, toRef: reverse ? root : target, relationType })} />}
    {notice && <span role="status">{notice}</span>}
    {Object.entries(groups()).map(([type,label]) => {
      const rows = page?.items.filter(i => i.relationship === type)
      if (!rows?.length) return null
      return <div key={type}><strong>{label}</strong>
        {rows.map(row => {
          const { kind, id } = row.stableRef
          const missing = row.title === null
          return <div className="rel-row" key={row.direction + kind + id}>
            <button type="button" disabled={missing} onClick={() => open(row)}>
              {row.direction === 'both' ? '↔' : row.direction === 'in' ? '←' : '→'} {name(kind)} #{id} · {missing ? t('已失效') : row.title}
              {!missing && <small> · {state(row)}</small>}
            </button>
            {row.edge ? <button type="button" disabled={saving}
              onClick={() => change('/' + row.edge!.id, { version: row.edge!.version }, true)}>{t('移除人工关联')}</button>
              : <small>{t('管理入口')} · {name(row.source.kind)} #{row.source.id}</small>}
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
  return <div className="rel-panel" onDoubleClick={e => e.stopPropagation()}>
    <button type="button" className="rel-toggle" aria-expanded={expanded} onClick={() => expand(!expanded)}>
      <span aria-hidden="true">{expanded ? '▾' : '▸'}</span> {t('关联与被引用')}
    </button>
    {expanded && <List root={root} />}
  </div>
}

export function Relations(root: ResourceRef) {
  return <Panel key={root.kind + ':' + root.id} root={root} />
}
