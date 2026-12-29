import { useLayoutEffect, useRef, useState } from 'react'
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
export function Picker<T>({ path, label, option, confirm, disabled, link, statuses, exclude, batch }: {
  path: string; label: string; option: (row: T) => Option; confirm: string; disabled?: boolean
  batch?: (items: Option[]) => Promise<Map<string, boolean>>
  statuses?: Record<string,string>; exclude?: string
  link: (id: string, selected: Option) => Promise<void>
}) {
  const [multi, setMulti] = useState(false)
  const [chosen, choose] = useState<Option[]>([])
  const [results, report] = useState(new Map<string, boolean>())
  const submitting = useRef(false)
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
  function toggle(o: Option) {
    choose(old => old.some(x => x.id === o.id) ? old.filter(x => x.id !== o.id) : [...old, o])
  }
  async function confirmBatch() {
    if (!batch || submitting.current) return
    submitting.current = true
    setSaving(true)
    try {
      const outcomes = await batch(chosen.filter(o => !results.get(o.id)))
      report(old => new Map([...old, ...outcomes]))
      reset()
      reload(n => n+1)
    } finally { setSaving(false); submitting.current = false }
  }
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
    {batch && <button className="btn btn-sm" disabled={locked} onClick={() => {
      setMulti(!multi); select(''); setError('')
    }}>{multi ? t('取消多选') : chosen.length ? t('恢复多选') : t('多选')}</button>}
    {!multi && <select className="input" value={selected} aria-label={t('选择匹配项')} disabled={locked || !options.length}
      onChange={e => { select(e.target.value); setError('') }}>
      <option value="">{loading ? t('加载中…') : options.length ? t('选择匹配项') : t('没有匹配项')}</option>
      {options.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
    </select>}
    {multi && <div className="proj-options">
      {!loading && !options.length && <span>{t('没有匹配项')}</span>}
      {options.map(o => <label key={o.id}><input type="checkbox" disabled={locked || !!results.get(o.id)}
        checked={chosen.some(c => c.id === o.id)} onChange={() => toggle(o)} />{o.label}</label>)}
    </div>}
    {failed || page?.nextCursor ? <button type="button" className="btn btn-sm" disabled={locked || loading}
      onClick={() => failed ? reload(n => n+1) : setCursor(page!.nextCursor!)}>
      {failed ? t('加载失败，重试') : t('加载更多')}</button> : null}
    {multi ? <div className="proj-batch">
      <strong>{t('已选择 {n} 项', { n: chosen.length })}</strong>
      {chosen.map(o => <div key={o.id} className="proj-link-row">
        <span>{o.label}</span>
        {results.has(o.id) && <span className={results.get(o.id) ? 'proj-badge-ok' : 'proj-warn'} role="status">
          {results.get(o.id) ? t('已关联') : t('未确认更改，请刷新关联后核对。')}</span>}
        {!results.get(o.id) && <button className="btn btn-sm" disabled={locked} onClick={() => toggle(o)}>{t('移除')}</button>}
      </div>)}
      <div className="proj-form-inline">
        <button className="btn btn-sm btn-primary" disabled={locked || !chosen.some(o => !results.get(o.id))}
          onClick={() => void confirmBatch()}>{t('确认关联所选项')}</button>
        <button className="btn btn-sm" disabled={locked} onClick={() => { choose([]); report(new Map()) }}>{t('清空选择')}</button>
      </div>
    </div> : <button type="button" className="btn btn-primary btn-sm" disabled={locked || !selected} onClick={() => void submit()}>
      <Link2 size={14} />{confirm}</button>}
    {selected && <span className="proj-selection">{options.find(o => o.id === selected)?.label}</span>}
    {error && <span role="alert" className="proj-warn">{error}</span>}
  </div>
}

function addLink(project: string, kind: LinkKind, id: string) {
  return request<{ link: { kind: string; resourceId: string } }>('/projects/' + project + '/links',
    { method: 'POST', body: JSON.stringify({ kind, id }), signal: AbortSignal.timeout(30000) }).then(r => {
    if (r.link?.kind !== kind || r.link.resourceId !== id) throw new Error()
  })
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
      batch={async items => {
        const outcomes = new Map<string, boolean>()
        setBusy(true)
        try {
          for (const item of items) {
            try { await addLink(String(projectId), kind, item.id); outcomes.set(item.id, true) }
            catch { outcomes.set(item.id, false) }
          }
          await refresh()
          return outcomes
        } finally { setBusy(false) }
      }}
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
