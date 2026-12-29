import { useLayoutEffect, useState } from 'react'
import { Link2 } from 'lucide-react'
import { request } from '../lib/api'
import { STATUS_META } from '../lib/format'
import { t } from '../lib/i18n'
import { taskState } from '../lib/workflow'
import '../styles/projects.css'

export const KINDS = ['note', 'task', 'asset', 'service', 'host', 'monitor'] as const
export type LinkKind = typeof KINDS[number]
export function kindLabel(kind: LinkKind) {
  return {
    note: t('便签'), task: t('任务'), asset: t('资产'), service: t('服务'), host: t('主机'), monitor: t('观测项'),
  }[kind]
}

export function statusLabel(kind: LinkKind, status: string) {
  if (kind === 'task') return taskState(status)
  if (kind === 'asset') return STATUS_META[status]?.label ?? status
  if (kind === 'note') return status === 'done' ? t('已完成') : t('未完成')
  if (kind === 'monitor') return status === 'enabled' ? t('已启用') : t('已禁用')
  return t('可用')
}

type Page<T> = { items: T[]; nextCursor: string | null }
type Candidate = { resourceId: string; title: string; status: string }
export type Option = { id: string; label: string; resource?: import('../../shared/relations').Resource }

// 查询变化时撤销旧请求，选择只对当前查询有效。回车搜索不触发关联。
export function Picker<T>({ path, label, option, confirm, disabled, link, statuses, exclude }: {
  path: string; label: string; option: (row: T) => Option; confirm: string; disabled?: boolean
  statuses?: Record<string,string>; exclude?: string
  link: (id: string, selected: Option) => Promise<void>
}) {
  const [status, setStatus] = useState('')
  const [term, setTerm] = useState('')
  const [page, setPage] = useState<Page<T>>()
  const [cursor, setCursor] = useState('')
  const [selected, select] = useState('')
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [epoch, reload] = useState(0)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  useLayoutEffect(() => {
    const abort = new AbortController()
    setLoading(true)
    setFailed(false)
    const timer = setTimeout(async () => {
      try {
        const data = await request<Page<T>>(path + (status ? '&status=' + status : '') + '&q=' + encodeURIComponent(term.trim()) +
          (cursor ? '&cursor=' + cursor : ''), { signal: abort.signal })
        if (!abort.signal.aborted) setPage(old => cursor && old ? { ...data, items: old.items.concat(data.items) } : data)
      } catch {
        if (!abort.signal.aborted) setFailed(true)
      } finally {
        if (!abort.signal.aborted) setLoading(false)
      }
    }, 180)
    return () => { clearTimeout(timer); abort.abort() }
  }, [path, term, status, cursor, epoch])
  const locked = saving || disabled
  const options = page?.items.map(option).filter(o => o.id !== exclude) ?? []
  async function submit() {
    setSaving(true)
    setError('')
    try {
      const chosen = options.find(o => o.id === selected)
      if (!chosen) return
      await link(selected, chosen)
      select('')
      setCursor('')
      setPage(undefined)
      reload(n => n + 1)
    } catch {
      setError(t('关联失败，请核对资源是否存在或是否存在跨项目依赖冲突。'))
    } finally { setSaving(false) }
  }
  function reset() {
    setCursor(''); setPage(undefined); select(''); setError('')
  }
  return <div className="proj-form-inline proj-picker">
    <input type="search" className="input" maxLength={200} disabled={locked} aria-label={label} placeholder={label}
      onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.preventDefault() }}
      value={term} onChange={e => { setTerm(e.target.value); reset() }} />
    {statuses && <select className="input" aria-label={t('候选状态')} disabled={locked} value={status}
      onChange={e => { setStatus(e.target.value); reset() }}>
      <option value="">{t('全部状态')}</option>
      {Object.entries(statuses).map(([value,name]) => <option key={value} value={value}>{name}</option>)}
    </select>}
    <select className="input" value={selected} aria-label={t('选择匹配项')} disabled={locked || !options.length}
      onChange={e => { select(e.target.value); setError('') }}>
      <option value="">{loading ? t('加载中…') : options.length ? t('选择匹配项') : t('没有匹配项')}</option>
      {options.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
    </select>
    {failed || page?.nextCursor ? <button type="button" className="btn btn-sm" disabled={locked || loading}
      onClick={() => failed ? reload(n => n+1) : setCursor(page!.nextCursor!)}>
      {failed ? t('加载失败，重试') : t('加载更多')}</button> : null}
    <button type="button" className="btn btn-primary btn-sm" disabled={locked || !selected} onClick={() => void submit()}>
      <Link2 size={14} />{confirm}</button>
    {selected && <span className="proj-selection">{options.find(o => o.id === selected)?.label}</span>}
    {error && <span role="alert" className="proj-warn">{error}</span>}
  </div>
}

function addLink(project: string, kind: LinkKind, id: string) {
  return request('/projects/' + project + '/links', { method: 'POST', body: JSON.stringify({ kind, id }) })
}

export function ResourcePicker({ projectId, busy, setBusy, refresh }: {
  projectId: number; busy: boolean; setBusy: (busy: boolean) => void; refresh: () => Promise<void>
}) {
  const [kind, setKind] = useState<LinkKind>('task')
  return <div className="proj-form-inline">
    <select className="input" aria-label={t('资源类型')} value={kind} disabled={busy}
      onChange={e => setKind(e.target.value as LinkKind)}>
      {KINDS.map(k => <option key={k} value={k}>{kindLabel(k)}</option>)}
    </select>
    <Picker<Candidate> key={kind} path={'/projects/' + projectId + '/candidates?kind=' + kind}
      label={t('搜索资源标题或 ID')} confirm={t('确认关联')} disabled={busy}
      option={r => ({ id: r.resourceId, label: '#' + r.resourceId + ' · ' + statusLabel(kind, r.status) + ' · ' + r.title })}
      link={async id => {
        setBusy(true)
        try { await addLink(String(projectId), kind, id); await refresh() } finally { setBusy(false) }
      }} />
  </div>
}

export function ProjectPicker({ taskId, refresh }: { taskId: number; refresh: () => void }) {
  const [linked, setLinked] = useState('')
  const [open, setOpen] = useState(false)
  return <details onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>{t('关联项目')}</summary>
    {linked && <span role="status">{t('已关联项目')} #{linked}</span>}
    {open && <Picker<{ id: number; name: string }> path="/projects?archived=false" label={t('搜索项目名称')}
      confirm={t('确认关联')} option={p => ({ id: String(p.id), label: '#' + p.id + ' · ' + p.name })}
      link={async id => { await addLink(id, 'task', String(taskId)); setLinked(id); refresh() }} />}
  </details>
}
