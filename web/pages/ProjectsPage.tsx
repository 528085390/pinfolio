import { Relations } from '../components/Relations'
import { useEffect, useRef, useState } from 'react'
import { Archive, FolderInput, FolderKanban, Globe, Plus, Sparkles, Unlink } from 'lucide-react'
import { api, request, type NoteScope } from '../lib/api'
import { Spinner } from '../components/ui'
import { t } from '../lib/i18n'
import { KINDS, kindLabel, ResourcePicker, type LinkKind } from './ProjectPicker'
import { NoteScopeModal, type ScopeCandidate } from './notes/NoteScopeModal'
import '../styles/inbox.css'
import '../styles/projects.css'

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
  target?: { id: number; archived: boolean }
  onJump: (kind: LinkKind, resourceId: string) => void
}

export default function ProjectsPage({ onJump, target }: ProjectsPageProps) {
  const [archived, setArchived] = useState(target?.archived ?? false)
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

  const [tagQuery, setTagQuery] = useState('')
  const [suggestions, setSuggestions] = useState<Suggestion[] | null>(null)
  const [selectedNoteIds, setSelectedNoteIds] = useState<number[]>([])
  const [scopeDialog, setScopeDialog] = useState<{ targetScope: NoteScope; items: ScopeCandidate[] } | null>(null)
  const [scopeNotice, setScopeNotice] = useState<{ text: string; restoreIds: number[] } | null>(null)

  const listSerial = useRef(0)
  const detailSerial = useRef(0)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      listSerial.current += 1
      detailSerial.current += 1
    }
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
    setSuggestions(null)
    void loadList()
    return () => { listSerial.current += 1 }
  }, [archived])

  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    if (target) {
      setArchived(target.archived)
      setSelectedId(target.id)
    }
  }, [target])
  useEffect(() => {
    if (target && detail?.id === target.id && selectedId === target.id) heading.current?.scrollIntoView({ block: 'nearest' })
  }, [target, detail, selectedId, loadingList])
  function switchArchive(value: boolean) {
    if (archived !== value) { setSelectedId(undefined); setArchived(value) }
  }

  useEffect(() => {
    setSuggestions(null)
    setEditMode(false)
    setSelectedNoteIds([])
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

  return <div className="page page-wide ib-page projects-page">
    <div className="proj-toolbar">
      <div className="ib-actions">
        <button className="btn btn-sm" disabled={busy} aria-pressed={!archived} onClick={() => switchArchive(false)}>{t('活跃项目')}</button>
        <button className="btn btn-sm" disabled={busy} aria-pressed={archived} onClick={() => switchArchive(true)}>{t('已归档')}</button>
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
            list.items.map(p => <button key={p.id} className="proj-list-item" disabled={busy} aria-current={p.id === selectedId}
              onClick={() => setSelectedId(p.id)}>
              <strong>#{p.id} · {p.name}</strong>
              <span className="proj-counts">
                {KINDS.filter(k => p.counts[k] > 0).map(k => <span key={k}>{kindLabel(k)} {p.counts[k]}</span>)}
              </span>
            </button>)}
          {list?.nextCursor && <button className="btn" onClick={() => void loadList(list.nextCursor!)}>{t('加载更多')}</button>}
        </div>

        <div className="proj-card">
          {error && <div className="proj-warn" role="alert">{error} {selectedId && <button className="btn btn-sm" onClick={() => void loadDetail(selectedId)}>{t('刷新记录')}</button>}</div>}
          {scopeNotice && (
            <div className="scope-entry-bar is-warn" role="status">
              <span>{scopeNotice.text}</span>
              <div className="grow" />
              {scopeNotice.restoreIds.length > 0 && (
                <button
                  className="btn btn-sm"
                  disabled={busy}
                  onClick={() => void run(async () => {
                    const fresh = await Promise.all(scopeNotice.restoreIds.map(id => api.notes.get(id)))
                    setScopeDialog({
                      targetScope: 'normal',
                      items: fresh.map(n => ({
                        id: n.id,
                        title: n.content,
                        version: n.version,
                        scope: n.scope,
                        archived: n.archived,
                        projects: n.projects,
                        activeProjectCount: n.projects.filter(p => !p.archived).length,
                      })),
                    })
                  })}
                >
                  <Globe size={13} /> {t('恢复全局显示')}
                </button>
              )}
              <button className="btn btn-ghost btn-sm" onClick={() => setScopeNotice(null)}>{t('关闭')}</button>
            </div>
          )}
          {!selectedId ? <div className="empty">{t('请选择一个项目查看关联资源')}</div> :
            detail?.id !== selectedId ? <Spinner /> : <>
              <div className="proj-head">
                <div>
                  <h3 ref={heading} style={{ margin: 0 }}>#{detail.id} · {detail.name}</h3>
                  {detail.description && <p className="muted" style={{ margin: '4px 0 0' }}>{detail.description}</p>}
                </div>
                <div className="ib-actions">
                  {!detail.archived && <button className="btn btn-sm" disabled={busy} onClick={() => setEditMode(v => !v)}>{t('编辑项目')}</button>}
                  <button className="btn btn-sm" disabled={busy} onClick={() => {
                    if (!detail.archived && !window.confirm(t('确定归档此项目？旧任务与便签仍可独立访问。'))) return
                    void run(async () => {
                      const res = await request<ProjectSummary & { orphanedProjectOnlyNotes?: Array<{ id: number; title: string }> }>(
                        '/projects/' + detail.id + (detail.archived ? '/restore' : '/archive'),
                        {
                          method: 'POST',
                          body: JSON.stringify({ version: detail.version }),
                        },
                      )
                      if (res.orphanedProjectOnlyNotes?.length) {
                        setScopeNotice({
                          text: t('项目已归档。以下 {n} 条项目资料已无其他活跃项目，仍可在「便签 → 项目资料」与全局搜索中找到或恢复：{names}', {
                            n: res.orphanedProjectOnlyNotes.length,
                            names: res.orphanedProjectOnlyNotes.map(x => `#${x.id} ${x.title}`).join(t('、')),
                          }),
                          restoreIds: res.orphanedProjectOnlyNotes.map(x => x.id),
                        })
                      }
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

              <Relations kind="project" id={detail.id} />
              {!detail.archived && <ResourcePicker key={detail.id + ':' + detail.links.length} projectId={detail.id}
                busy={busy} setBusy={setBusy} refresh={async () => {
                  setSuggestions(null)
                  await loadDetail(detail.id)
                  await loadList()
                }} />}

              {KINDS.map(k => {
                const items = detail.grouped[k]
                if (!items.length) return null
                const activeNotes = k === 'note' ? items.filter(it => it.status === 'available') : []
                const toCandidate = (item: ProjectLink): ScopeCandidate => ({
                  id: Number(item.resourceId),
                  title: item.title ?? '#' + item.resourceId,
                  version: Number(item.meta?.version ?? 1),
                  scope: item.meta?.scope === 'project_only' ? 'project_only' : 'normal',
                  archived: item.meta?.reason === 'archived',
                  activeProjectCount: Number(item.meta?.activeProjectCount ?? (detail.archived ? 0 : 1)),
                })
                return <div className="proj-group" key={k}>
                  <div className="proj-group-head">
                    <h4>{kindLabel(k)} ({items.length})</h4>
                    {k === 'note' && !detail.archived && activeNotes.length > 0 && (
                      <div className="proj-note-batch">
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => {
                            const ids = activeNotes.map(it => Number(it.resourceId))
                            setSelectedNoteIds(prev => prev.length === ids.length ? [] : ids)
                          }}
                        >
                          {selectedNoteIds.length === activeNotes.length ? t('取消全选') : t('全选资料')}
                        </button>
                        {selectedNoteIds.length > 0 && (
                          <>
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={busy}
                              onClick={() => setScopeDialog({
                                targetScope: 'project_only',
                                items: activeNotes.filter(it => selectedNoteIds.includes(Number(it.resourceId))).map(toCandidate),
                              })}
                            >
                              <FolderInput size={13} /> {t('收纳已选（{n}）', { n: selectedNoteIds.length })}
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={busy}
                              onClick={() => setScopeDialog({
                                targetScope: 'normal',
                                items: activeNotes.filter(it => selectedNoteIds.includes(Number(it.resourceId))).map(toCandidate),
                              })}
                            >
                              <Globe size={13} /> {t('恢复已选（{n}）', { n: selectedNoteIds.length })}
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                  {items.map(item => {
                    const isNote = k === 'note'
                    const isArchivedNote = isNote && item.status === 'unavailable' && item.meta?.reason === 'archived'
                    const noteScope: NoteScope = item.meta?.scope === 'project_only' ? 'project_only' : 'normal'
                    const noteId = isNote ? Number(item.resourceId) : 0
                    const isLastActive = isNote && noteScope === 'project_only' && Number(item.meta?.activeProjectCount ?? 0) <= 1 && !detail.archived
                    return <div className="proj-link-row" key={item.id}>
                      <div className="proj-link-main">
                        {isNote && item.status === 'available' && !detail.archived && (
                          <input
                            type="checkbox"
                            className="note-select-box"
                            checked={selectedNoteIds.includes(noteId)}
                            aria-label={t('选择便签 #{id}', { id: noteId })}
                            onChange={() => setSelectedNoteIds(prev => prev.includes(noteId) ? prev.filter(x => x !== noteId) : [...prev, noteId])}
                          />
                        )}
                        <span className="proj-badge">#{item.resourceId}</span>
                        {item.status === 'available' ? (
                          <>
                            <button className="btn btn-ghost btn-sm proj-link-title" onClick={() => onJump(item.kind, item.resourceId)}>
                              {item.title}
                            </button>
                            {isNote && (
                              <span className={noteScope === 'project_only' ? 'scope-pill' : 'proj-badge'}>
                                {noteScope === 'project_only' ? t('项目资料') : t('全局显示')}
                              </span>
                            )}
                          </>
                        ) : isArchivedNote ? (
                          <>
                            <span className="proj-badge proj-badge-archived"><Archive size={11} /> {t('已归档 · 只读')}</span>
                            <button className="btn btn-ghost btn-sm proj-link-title" onClick={() => onJump('note', item.resourceId)}>
                              {item.title}
                            </button>
                          </>
                        ) : <span className="proj-link-missing">{isNote ? t('源记录已删除') : t('源记录已删除或归档')}</span>}
                      </div>
                      <div className="proj-link-actions">
                        {isNote && item.status === 'available' && (
                          <button
                            className="btn btn-sm"
                            disabled={busy}
                            onClick={() => setScopeDialog({
                              targetScope: noteScope === 'project_only' ? 'normal' : 'project_only',
                              items: [toCandidate(item)],
                            })}
                          >
                            {noteScope === 'project_only' ? <Globe size={13} /> : <FolderInput size={13} />}
                            {noteScope === 'project_only' ? t('恢复全局显示') : t('收纳到项目')}
                          </button>
                        )}
                        <button className="btn btn-sm" disabled={busy} onClick={() => {
                          if (isLastActive && !window.confirm(t('此资料已从默认便签隐藏，且当前项目是它唯一的活跃项目。解除后仍可在「便签 → 项目资料」和全局搜索中找到并恢复。确认解除？'))) return
                          void run(async () => {
                            const res = await request<{ ok: true; noteScopeWarning?: { noteId: number; scope: 'project_only'; activeProjectCount: number } }>(
                              '/projects/' + detail.id + '/links/' + item.id,
                              { method: 'DELETE' },
                            )
                            if (res.noteScopeWarning) {
                              setScopeNotice({
                                text: t('已解除关联。便签 #{id} 仍为「项目资料」且当前无活跃项目，仍可在「便签 → 项目资料」与全局搜索中找到或恢复。', { id: res.noteScopeWarning.noteId }),
                                restoreIds: [res.noteScopeWarning.noteId],
                              })
                            }
                            setSelectedNoteIds(prev => prev.filter(x => x !== noteId))
                            await loadDetail(detail.id)
                            await loadList()
                          })
                        }}><Unlink size={13} />{t('解除关联')}</button>
                      </div>
                    </div>
                  })}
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
    {scopeDialog && (
      <NoteScopeModal
        targetScope={scopeDialog.targetScope}
        items={scopeDialog.items}
        onClose={() => setScopeDialog(null)}
        onDone={() => {
          setSelectedNoteIds([])
          setScopeNotice(null)
          if (selectedId) void loadDetail(selectedId)
          void loadList()
        }}
      />
    )}
  </div>
}
