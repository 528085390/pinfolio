import { useEffect, useRef, useState } from 'react'
import { FolderKanban, Link2, Plus, Sparkles, Unlink } from 'lucide-react'
import { request } from '../lib/api'
import { Spinner } from '../components/ui'
import { t } from '../lib/i18n'
import '../styles/projects.css'

type LinkKind = 'note' | 'task' | 'asset' | 'service' | 'host' | 'monitor'
const KINDS: LinkKind[] = ['note', 'task', 'asset', 'service', 'host', 'monitor']

type ProjectSummary = {
  id: number
  name: string
  description: string
  archived: boolean
  version: number
  updatedAt: string
  counts: Record<LinkKind, number>
}

type ProjectLink = {
  id: number
  kind: LinkKind
  resourceId: string
  title: string | null
  status: 'available' | 'unavailable'
  meta?: Record<string, unknown>
}

type ProjectDetail = ProjectSummary & {
  links: ProjectLink[]
  grouped: Record<LinkKind, ProjectLink[]>
}

type Suggestion = { kind: LinkKind; resourceId: string; title: string; matchedTag: string }
type Page<T> = { items: T[]; nextCursor: string | null }

export type ProjectsPageProps = {
  onJump: (kind: LinkKind, resourceId: string) => void
}

function kindLabel(k: LinkKind) {
  return t('项目分组_' + k)
}

export default function ProjectsPage({ onJump }: ProjectsPageProps) {
  const [archived, setArchived] = useState(false)
  const [list, setList] = useState<Page<ProjectSummary>>()
  const [selectedId, setSelectedId] = useState<number>()
  const [detail, setDetail] = useState<ProjectDetail>()
  const [loadingList, setLoadingList] = useState(false)
  const [failed, setFailed] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const [newDesc, setNewDesc] = useState('')

  const [editMode, setEditMode] = useState(false)
  const [editName, setEditName] = useState('')
  const [editDesc, setEditDesc] = useState('')

  const [linkKind, setLinkKind] = useState<LinkKind>('note')
  const [linkId, setLinkId] = useState('')

  const [tagQuery, setTagQuery] = useState('')
  const [suggestions, setSuggestions] = useState<Suggestion[] | null>(null)

  const listSerial = useRef(0)
  const detailSerial = useRef(0)
  const mounted = useRef(true)
  useEffect(() => () => {
    mounted.current = false
    listSerial.current += 1
    detailSerial.current += 1
  }, [])

  async function loadList(cursor?: string) {
    const n = ++listSerial.current
    setLoadingList(true)
    setFailed(false)
    try {
      const data = await request<Page<ProjectSummary>>(
        '/projects?archived=' + String(archived) + (cursor ? '&cursor=' + cursor : ''),
      )
      if (n !== listSerial.current || !mounted.current) return
      setList(old => cursor && old ? { ...data, items: old.items.concat(data.items) } : data)
    } catch {
      if (n === listSerial.current && mounted.current) setFailed(true)
    } finally {
      if (n === listSerial.current && mounted.current) setLoadingList(false)
    }
  }

  async function loadDetail(id: number) {
    const n = ++detailSerial.current
    setError('')
    try {
      const data = await request<ProjectDetail>('/projects/' + id)
      if (n !== detailSerial.current || !mounted.current) return
      setDetail(data)
      setEditName(data.name)
      setEditDesc(data.description)
    } catch {
      if (n === detailSerial.current && mounted.current) setError(t('操作冲突，请刷新后重试。'))
    }
  }

  useEffect(() => {
    setList(undefined)
    setSelectedId(undefined)
    setDetail(undefined)
    setSuggestions(null)
    void loadList()
    return () => { listSerial.current += 1 }
  }, [archived])

  useEffect(() => {
    setSuggestions(null)
    setEditMode(false)
    if (selectedId) void loadDetail(selectedId)
    else setDetail(undefined)
    return () => { detailSerial.current += 1 }
  }, [selectedId])

  async function run(fn: () => Promise<void>, fallback = t('操作冲突，请刷新后重试。')) {
    setBusy(true)
    setError('')
    try { await fn() } catch (e) {
      if (!mounted.current) return
      const status = (e as { status?: number }).status
      setError(status === 409 ? t('操作冲突，请刷新后重试。') : fallback)
    } finally { if (mounted.current) setBusy(false) }
  }

  return <div className="page-wide ib-page projects-page">
    <div className="proj-toolbar">
      <div className="ib-actions">
        <button className="btn btn-sm" aria-pressed={!archived} onClick={() => setArchived(false)}>{t('活跃项目')}</button>
        <button className="btn btn-sm" aria-pressed={archived} onClick={() => setArchived(true)}>{t('已归档')}</button>
      </div>
      <button className="btn btn-primary" onClick={() => setCreating(v => !v)}><Plus size={16} />{t('新建项目')}</button>
    </div>

    {creating && <form className="proj-card" style={{ marginBottom: 14 }} onSubmit={e => {
      e.preventDefault()
      void run(async () => {
        const created = await request<ProjectSummary>('/projects', {
          method: 'POST',
          body: JSON.stringify({ name: newName, description: newDesc }),
        })
        setNewName(''); setNewDesc(''); setCreating(false)
        setArchived(false)
        await loadList()
        setSelectedId(created.id)
      })
    }}>
      <div className="proj-form-inline">
        <input className="input" required maxLength={120} placeholder={t('项目名称')} value={newName} onChange={e => setNewName(e.target.value)} />
        <input className="input" maxLength={4000} placeholder={t('项目描述')} value={newDesc} onChange={e => setNewDesc(e.target.value)} />
        <button className="btn btn-primary" disabled={busy || !newName.trim()}>{t('保存项目')}</button>
        <button type="button" className="btn" onClick={() => setCreating(false)}>{t('关闭')}</button>
      </div>
    </form>}

    {failed ? <button className="btn" onClick={() => void loadList()}>{t('加载失败，重试')}</button> :
      !list && loadingList ? <Spinner /> :
      <div className="proj-layout">
        <div className="proj-card">
          {!list?.items.length ? <div className="empty"><FolderKanban size={22} />{t('暂无项目')}</div> :
            list.items.map(p => <button key={p.id} className="proj-list-item" aria-current={p.id === selectedId}
              onClick={() => setSelectedId(p.id)}>
              <strong>#{p.id} · {p.name}</strong>
              <span className="proj-counts">
                {KINDS.filter(k => p.counts[k] > 0).map(k => <span key={k}>{kindLabel(k)} {p.counts[k]}</span>)}
              </span>
            </button>)}
          {list?.nextCursor && <button className="btn" onClick={() => void loadList(list.nextCursor!)}>{t('加载更多')}</button>}
        </div>

        <div className="proj-card">
          {error && <div className="proj-warn" role="alert">{error} {detail && <button className="btn btn-sm" onClick={() => void loadDetail(detail.id)}>{t('刷新记录')}</button>}</div>}
          {!selectedId ? <div className="empty">{t('请选择一个项目查看关联资源')}</div> :
            !detail ? <Spinner /> : <>
              <div className="proj-head">
                <div>
                  <h3 style={{ margin: 0 }}>#{detail.id} · {detail.name}</h3>
                  {detail.description && <p className="muted" style={{ margin: '4px 0 0' }}>{detail.description}</p>}
                </div>
                <div className="ib-actions">
                  {!detail.archived && <button className="btn btn-sm" disabled={busy} onClick={() => setEditMode(v => !v)}>{t('编辑项目')}</button>}
                  <button className="btn btn-sm" disabled={busy} onClick={() => {
                    if (!detail.archived && !window.confirm(t('确定归档此项目？旧任务与便签仍可独立访问。'))) return
                    void run(async () => {
                      await request('/projects/' + detail.id + (detail.archived ? '/restore' : '/archive'), {
                        method: 'POST',
                        body: JSON.stringify({ version: detail.version }),
                      })
                      setSelectedId(undefined)
                      await loadList()
                    })
                  }}>{detail.archived ? t('恢复项目') : t('归档项目')}</button>
                </div>
              </div>

              {editMode && <form className="proj-form-inline" onSubmit={e => {
                e.preventDefault()
                void run(async () => {
                  await request('/projects/' + detail.id, {
                    method: 'PATCH',
                    body: JSON.stringify({ name: editName, description: editDesc, version: detail.version }),
                  })
                  setEditMode(false)
                  await loadDetail(detail.id)
                  await loadList()
                })
              }}>
                <input className="input" required maxLength={120} value={editName} onChange={e => setEditName(e.target.value)} />
                <input className="input" maxLength={4000} value={editDesc} onChange={e => setEditDesc(e.target.value)} />
                <button className="btn btn-primary btn-sm" disabled={busy}>{t('保存项目')}</button>
              </form>}

              {!detail.archived && <form className="proj-form-inline" onSubmit={e => {
                e.preventDefault()
                void run(async () => {
                  await request('/projects/' + detail.id + '/links', {
                    method: 'POST',
                    body: JSON.stringify({ kind: linkKind, id: linkId.trim() }),
                  })
                  setLinkId('')
                  await loadDetail(detail.id)
                  await loadList()
                }, t('关联失败，请核对资源是否存在或是否存在跨项目依赖冲突。'))
              }}>
                <select className="input" aria-label={t('资源类型')} value={linkKind} onChange={e => setLinkKind(e.target.value as LinkKind)}>
                  {KINDS.map(k => <option key={k} value={k}>{kindLabel(k)}</option>)}
                </select>
                <input className="input" required aria-label={t('资源 ID')} placeholder={t('资源 ID')} value={linkId} onChange={e => setLinkId(e.target.value)} />
                <button className="btn btn-primary btn-sm" disabled={busy || !linkId.trim()}><Link2 size={14} />{t('关联')}</button>
              </form>}

              {KINDS.map(k => {
                const items = detail.grouped[k]
                if (!items.length) return null
                return <div className="proj-group" key={k}>
                  <h4>{kindLabel(k)} ({items.length})</h4>
                  {items.map(item => <div className="proj-link-row" key={item.id}>
                    <div className="proj-link-main">
                      <span className="proj-badge">#{item.resourceId}</span>
                      {item.status === 'available' ? (
                        <button className="btn btn-ghost btn-sm proj-link-title" onClick={() => onJump(item.kind, item.resourceId)}>
                          {item.title}
                        </button>
                      ) : <span className="proj-link-missing">{t('源记录已删除或归档')}</span>}
                    </div>
                    <button className="btn btn-sm" disabled={busy} onClick={() => void run(async () => {
                      await request('/projects/' + detail.id + '/links/' + item.id, { method: 'DELETE' })
                      await loadDetail(detail.id)
                      await loadList()
                    })}><Unlink size={13} />{t('解除关联')}</button>
                  </div>)}
                </div>
              })}

              {!detail.archived && <div className="proj-suggest">
                <div className="proj-form-inline">
                  <strong><Sparkles size={14} /> {t('标签推荐关联')}</strong>
                  <input className="input" placeholder={t('按标签或项目名查找候选')} value={tagQuery} onChange={e => setTagQuery(e.target.value)} />
                  <button className="btn btn-sm" disabled={busy} onClick={() => void run(async () => {
                    const rows = await request<Suggestion[]>(
                      '/projects/' + detail.id + '/suggestions' + (tagQuery.trim() ? '?tag=' + encodeURIComponent(tagQuery.trim()) : ''),
                    )
                    setSuggestions(rows)
                  })}>{t('筛选')}</button>
                </div>
                <small className="muted">{t('推荐仅只读展示，必须显式确认才会建立关联，同名标签绝不扩大权限。')}</small>
                {suggestions && (!suggestions.length ? <div className="muted">{t('未找到可推荐的未关联资源')}</div> :
                  suggestions.map(s => <div className="proj-link-row" key={`${s.kind}:${s.resourceId}`}>
                    <div className="proj-link-main">
                      <span className="proj-badge">{kindLabel(s.kind)} #{s.resourceId}</span>
                      <span className="proj-link-title">{s.title}</span>
                    </div>
                    <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => void run(async () => {
                      await request('/projects/' + detail.id + '/links', {
                        method: 'POST',
                        body: JSON.stringify({ kind: s.kind, id: s.resourceId }),
                      })
                      setSuggestions(old => old ? old.filter(x => !(x.kind === s.kind && x.resourceId === s.resourceId)) : old)
                      await loadDetail(detail.id)
                      await loadList()
                    })}>{t('关联')}</button>
                  </div>))}
              </div>}
            </>}
        </div>
      </div>}
  </div>
}
