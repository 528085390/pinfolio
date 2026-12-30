import { useEffect, useRef, useState } from 'react'
import { FolderKanban, RefreshCw, Search, X } from 'lucide-react'
import { request } from '../../lib/api'
import { t } from '../../lib/i18n'
import { Spinner } from '../../components/ui'
import type { CandidateProject, ProjectOption } from './types'

type ProjectPage = {
  items: Array<{ id: number; name: string; description?: string; archived: boolean; version: number }>
  nextCursor: string | null
}

type Props = {
  mode: 'single' | 'multi'
  selected: ProjectOption[]
  onChange: (next: ProjectOption[]) => void
  candidates?: CandidateProject[]
  excludeIds?: number[]
  disabled?: boolean
  refreshToken?: number
  onRefreshState?: (fresh: Map<number, ProjectOption | null>) => void
  label?: string
}

export function ProjectTargetPicker({
  mode,
  selected,
  onChange,
  candidates = [],
  excludeIds = [],
  disabled = false,
  refreshToken = 0,
  onRefreshState,
  label,
}: Props) {
  const [term, setTerm] = useState('')
  const [activeItems, setActiveItems] = useState<ProjectOption[]>([])
  const [archivedItems, setArchivedItems] = useState<ProjectOption[]>([])
  const [activeCursor, setActiveCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadErr, setLoadErr] = useState(false)
  const [localRefresh, setLocalRefresh] = useState(0)
  const [resolvedCandidates, setResolvedCandidates] = useState<ProjectOption[]>([])
  const seqRef = useRef(0)
  const excludeSet = new Set(excludeIds)

  const selectedIdsKey = selected.map(s => s.id).sort((a, b) => a - b).join(',')
  const candidatesKey = candidates.map(c => `${c.id}:${c.name}`).join('|')

  async function fetchProjects(query: string, cursor?: string) {
    const seq = ++seqRef.current
    setLoading(true)
    setLoadErr(false)
    try {
      const qParam = query.trim() ? `&q=${encodeURIComponent(query.trim())}` : ''
      const curParam = cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''
      const [activePage, archivedPage] = await Promise.all([
        request<ProjectPage>(`/projects?archived=false&limit=50${qParam}${curParam}`),
        cursor
          ? Promise.resolve<ProjectPage | null>(null)
          : request<ProjectPage>(`/projects?archived=true&limit=20${qParam}`).catch(() => null),
      ])
      if (seq !== seqRef.current) return
      const nextActive = activePage.items.map(p => ({
        id: p.id, name: p.name, description: p.description, archived: Boolean(p.archived), version: p.version,
      }))
      setActiveItems(prev => cursor ? [...prev, ...nextActive] : nextActive)
      setActiveCursor(activePage.nextCursor)
      if (!cursor && archivedPage) {
        setArchivedItems(archivedPage.items.map(p => ({
          id: p.id, name: p.name, description: p.description, archived: Boolean(p.archived), version: p.version,
        })))
      }
      if (!cursor && (refreshToken > 0 || localRefresh > 0)) {
        const known = new Map<number, ProjectOption | null>()
        for (const p of nextActive) known.set(p.id, p)
        if (archivedPage) {
          for (const p of archivedPage.items) {
            known.set(p.id, { id: p.id, name: p.name, description: p.description, archived: Boolean(p.archived), version: p.version })
          }
        }
        const needCheck = selected.map(s => s.id).filter(pid => !known.has(pid))
        await Promise.all(needCheck.map(async pid => {
          try {
            const detail = await request<ProjectOption>(`/projects/${pid}`)
            known.set(pid, {
              id: detail.id, name: detail.name, description: detail.description,
              archived: Boolean(detail.archived), version: detail.version,
            })
          } catch {
            known.set(pid, null)
          }
        }))
        if (seq !== seqRef.current) return
        if (onRefreshState) onRefreshState(known)
        if (selected.length) {
          const updated = selected.map(s => {
            if (!known.has(s.id)) return s
            const fresh = known.get(s.id)
            if (!fresh) return { ...s, missing: true }
            return { ...fresh, missing: false }
          })
          onChange(updated)
        }
      }
    } catch {
      if (seq === seqRef.current) setLoadErr(true)
    } finally {
      if (seq === seqRef.current) setLoading(false)
    }
  }

  useEffect(() => {
    const timer = setTimeout(() => { void fetchProjects(term) }, term ? 180 : 0)
    return () => { clearTimeout(timer); seqRef.current++ }
  }, [term, refreshToken, localRefresh])

  // 解析候选项目当前真实状态（避免规则建议过期后仍允许选择归档/已删除项目）
  useEffect(() => {
    if (!candidates.length) { setResolvedCandidates([]); return }
    let active = true
    void Promise.all(candidates.map(async c => {
      const hitActive = activeItems.find(p => p.id === c.id)
      if (hitActive) return hitActive
      const hitArchived = archivedItems.find(p => p.id === c.id)
      if (hitArchived) return hitArchived
      try {
        const d = await request<ProjectOption>(`/projects/${c.id}`)
        return {
          id: d.id, name: d.name, description: d.description,
          archived: Boolean(d.archived), version: d.version,
        }
      } catch {
        return { id: c.id, name: c.name, archived: false, version: 0, missing: true }
      }
    })).then(list => { if (active) setResolvedCandidates(list) })
    return () => { active = false }
  }, [candidatesKey, activeItems.length, archivedItems.length, refreshToken, localRefresh])

  const selectedSet = new Set(selected.map(s => s.id))

  function toggleProject(proj: ProjectOption) {
    if (disabled || proj.archived || proj.missing || excludeSet.has(proj.id)) return
    if (mode === 'single') {
      onChange(selectedSet.has(proj.id) ? [] : [proj])
      return
    }
    if (selectedSet.has(proj.id)) {
      onChange(selected.filter(s => s.id !== proj.id))
    } else {
      onChange([...selected, proj])
    }
  }

  function removeSelected(projectId: number) {
    if (disabled) return
    onChange(selected.filter(s => s.id !== projectId))
  }

  const visibleActive = activeItems.filter(p => !excludeSet.has(p.id))
  const visibleArchived = archivedItems.filter(p => !excludeSet.has(p.id))

  return (
    <div className="ib-proj-picker" data-selected-ids={selectedIdsKey}>
      <div className="ib-proj-head">
        <span className="ib-proj-title">
          <FolderKanban size={14} /> {label ?? t('归入项目（可选）')}
        </span>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={disabled || loading}
          onClick={() => setLocalRefresh(n => n + 1)}
          title={t('刷新项目列表')}
        >
          <RefreshCw size={13} /> {t('刷新项目')}
        </button>
      </div>

      <p className="ib-proj-hint">
        {mode === 'multi'
          ? t('默认不选。同一篇便签可关联多个活跃项目共享展示，不会复制多份。')
          : t('默认不选。任务仅可归属一个活跃项目。')}
      </p>

      {selected.length > 0 && (
        <div className="ib-proj-selected" role="list" aria-label={t('已选项目')}>
          {selected.map(p => {
            const invalidProj = p.archived || p.missing
            return (
              <span
                key={p.id}
                role="listitem"
                className={'ib-proj-chip is-selected' + (invalidProj ? ' is-invalid' : '')}
              >
                <span>#{p.id} {p.name}</span>
                {p.missing
                  ? <span className="ib-badge is-warn">{t('已删除')}</span>
                  : p.archived
                    ? <span className="ib-badge is-warn">{t('已归档')}</span>
                    : <span className="ib-proj-ver">v{p.version}</span>}
                <button
                  type="button"
                  className="ib-proj-chip-x"
                  disabled={disabled}
                  aria-label={t('移除项目 #{id}', { id: p.id })}
                  onClick={() => removeSelected(p.id)}
                >
                  <X size={12} />
                </button>
              </span>
            )
          })}
        </div>
      )}

      {resolvedCandidates.length > 0 && (
        <div className="ib-proj-candidates">
          <span className="ib-proj-sub">{t('推荐候选（需手动确认，不自动选中）')}</span>
          <div className="ib-proj-cand-list">
            {resolvedCandidates.map(c => {
              const unavailable = c.archived || c.missing || excludeSet.has(c.id)
              const checked = selectedSet.has(c.id)
              return (
                <button
                  key={c.id}
                  type="button"
                  className={'ib-proj-cand' + (checked ? ' is-selected' : '')}
                  disabled={disabled || unavailable}
                  onClick={() => toggleProject(c)}
                  aria-pressed={checked}
                >
                  <span>#{c.id} {c.name}</span>
                  {c.missing
                    ? <span className="ib-badge is-warn">{t('已删除，不可选')}</span>
                    : c.archived
                      ? <span className="ib-badge is-warn">{t('已归档，不可选')}</span>
                      : excludeSet.has(c.id)
                        ? <span className="ib-badge is-muted">{t('已关联')}</span>
                        : <span className="ib-badge is-ok">{checked ? t('已选中') : t('活跃')}</span>}
                </button>
              )
            })}
          </div>
        </div>
      )}

      <div className="ib-proj-search">
        <Search size={14} className="ib-proj-search-ico" aria-hidden="true" />
        <input
          type="search"
          className="input"
          value={term}
          disabled={disabled}
          maxLength={200}
          aria-label={t('搜索项目名称或 ID')}
          placeholder={t('搜索项目名称或 ID')}
          onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.preventDefault() }}
          onChange={e => setTerm(e.target.value)}
        />
      </div>

      {loadErr && (
        <div className="ib-proj-err">
          <span>{t('项目列表加载失败')}</span>
          <button type="button" className="btn btn-sm" onClick={() => setLocalRefresh(n => n + 1)}>{t('重试')}</button>
        </div>
      )}

      <div className="ib-proj-list" role="listbox" aria-multiselectable={mode === 'multi'} aria-label={t('可选项目列表')}>
        {loading && !activeItems.length && !archivedItems.length && <div className="ib-proj-empty"><Spinner /></div>}
        {!loading && !loadErr && visibleActive.length === 0 && visibleArchived.length === 0 && (
          <div className="ib-proj-empty">{t('没有匹配的项目')}</div>
        )}
        {visibleActive.map(p => {
          const checked = selectedSet.has(p.id)
          return (
            <label key={p.id} className={'ib-proj-option' + (checked ? ' is-selected' : '')}>
              <input
                type={mode === 'multi' ? 'checkbox' : 'radio'}
                name={mode === 'single' ? 'ib-proj-single' : undefined}
                checked={checked}
                disabled={disabled}
                onChange={() => toggleProject(p)}
              />
              <span className="ib-proj-opt-body">
                <span className="ib-proj-opt-name">#{p.id} {p.name}</span>
                <span className="ib-proj-opt-meta">
                  <span className="ib-badge is-ok">{t('活跃')}</span>
                  <span className="ib-proj-ver">v{p.version}</span>
                </span>
              </span>
            </label>
          )
        })}
        {visibleArchived.map(p => (
          <label key={'arch-' + p.id} className="ib-proj-option is-disabled" aria-disabled="true">
            <input type={mode === 'multi' ? 'checkbox' : 'radio'} disabled checked={false} onChange={() => {}} />
            <span className="ib-proj-opt-body">
              <span className="ib-proj-opt-name">#{p.id} {p.name}</span>
              <span className="ib-proj-opt-meta">
                <span className="ib-badge is-muted">{t('已归档，不可选')}</span>
              </span>
            </span>
          </label>
        ))}
        {activeCursor && (
          <div className="ib-proj-more">
            <button type="button" className="btn btn-sm" disabled={loading || disabled} onClick={() => void fetchProjects(term, activeCursor)}>
              {loading ? <Spinner /> : t('加载更多')}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
