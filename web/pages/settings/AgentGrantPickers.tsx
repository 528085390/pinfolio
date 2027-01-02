import { useEffect, useState } from 'react'
import { noteHeading } from '../../../shared/note-preview'
import { AlertTriangle, Search, X } from 'lucide-react'
import { request, requestPage } from '../../lib/api'
import type { Note, NoteProjectRef, NoteScope } from '../../lib/api/notes'
import { notePreviewLabels, t } from '../../lib/i18n'
import { taskState } from '../../lib/workflow'

export const MAX_GRANT_IDS = 200

export type NoteGrantItem = {
  id: number
  title: string
  scope: NoteScope
  projects: NoteProjectRef[]
  archived?: boolean
}

export type ProjectGrantItem = {
  id: number
  name: string
  archived?: boolean
  counts?: { note?: number; task?: number }
}

export type TaskGrantItem = {
  id: number
  title: string
  status: string
  projectId?: number | null
  projectName?: string | null
}

export type GrantRange<T> = { wildcard: true } | { wildcard: false; items: T[] }

export function noteTitleFromContent(content: string, _id: number): string {
  // 安全标题：只取 Markdown 标题（先脱敏），未命名便签固定显示「无标题」，不再拿正文当标题。
  return noteHeading(content, undefined, notePreviewLabels()) || t('无标题')
}

export function noteToGrantItem(n: Note): NoteGrantItem {
  return {
    id: n.id,
    title: noteTitleFromContent(n.content, n.id),
    scope: n.scope,
    projects: n.projects ?? [],
    archived: n.archived,
  }
}

function parseDirectId(raw: string): number | null {
  const m = /^#?([1-9]\d*)$/.exec(raw.trim())
  if (!m) return null
  const n = Number(m[1])
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

function WildcardSection({
  wildcard,
  warningText,
  confirmText,
  enableLabel,
  disableLabel,
  onEnable,
  onDisable,
  testId,
}: {
  wildcard: boolean
  warningText: string
  confirmText: string
  enableLabel: string
  disableLabel: string
  onEnable: () => void
  onDisable: () => void
  testId: string
}) {
  const [confirming, setConfirming] = useState(false)

  if (wildcard) {
    return (
      <div className="ib-grant-wildcard is-active" role="status" data-testid={testId}>
        <div className="ib-grant-wildcard-text">
          <AlertTriangle size={14} />
          <span>{warningText}</span>
        </div>
        <button type="button" className="btn btn-sm" onClick={onDisable}>
          {disableLabel}
        </button>
      </div>
    )
  }

  if (confirming) {
    return (
      <div className="ib-grant-wildcard is-confirm" role="alertdialog" aria-label={enableLabel} data-testid={testId}>
        <div className="ib-grant-wildcard-text">
          <AlertTriangle size={14} />
          <span>{confirmText}</span>
        </div>
        <div className="ib-grant-wildcard-actions">
          <button type="button" className="btn btn-sm" onClick={() => setConfirming(false)}>
            {t('取消')}
          </button>
          <button
            type="button"
            className="btn btn-sm ib-btn-danger"
            onClick={() => {
              setConfirming(false)
              onEnable()
            }}
          >
            {t('确认授权全部 (*)')}
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="ib-grant-wildcard-trigger">
      <button type="button" className="btn btn-sm btn-ghost" data-testid={testId} onClick={() => setConfirming(true)}>
        {enableLabel}
      </button>
    </div>
  )
}

export function NoteGrantPicker({
  value,
  onChange,
  hasWrite,
  disabled,
}: {
  value: GrantRange<NoteGrantItem>
  onChange: (next: GrantRange<NoteGrantItem>) => void
  hasWrite: boolean
  disabled?: boolean
}) {
  const [projects, setProjects] = useState<ProjectGrantItem[]>([])
  const [projectFilter, setProjectFilter] = useState('')
  const [query, setQuery] = useState('')
  const [candidates, setCandidates] = useState<NoteGrantItem[]>([])
  const [offset, setOffset] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)
  const [epoch, setEpoch] = useState(0)

  useEffect(() => {
    const abort = new AbortController()
    void (async () => {
      try {
        const list: ProjectGrantItem[] = []
        let cursor = ''
        for (let i = 0; i < 4; i++) {
          const qs = '/projects?archived=false&limit=50' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '')
          const data = await request<{ items: Array<{ id: number; name: string }>; nextCursor: string | null }>(qs, {
            signal: abort.signal,
          })
          if (abort.signal.aborted) return
          list.push(...data.items.map((p) => ({ id: p.id, name: p.name })))
          if (!data.nextCursor) break
          cursor = data.nextCursor
        }
        if (!abort.signal.aborted) setProjects(list)
      } catch {
        // Optional project filter; ignore if empty/failed
      }
    })()
    return () => abort.abort()
  }, [])

  useEffect(() => {
    if (value.wildcard) return
    const abort = new AbortController()
    setLoading(true)
    setError(false)
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const q = query.trim()
          const params = new URLSearchParams({
            archived: '0',
            scope: 'all',
            limit: '20',
            offset: String(offset),
          })
          if (q) params.set('q', q)
          if (projectFilter) params.set('projectId', projectFilter)
          const page = await requestPage<Note>('/notes?' + params.toString(), { signal: abort.signal })
          let mapped = page.items.filter((n) => !n.archived).map(noteToGrantItem)
          if (offset === 0) {
            const directId = parseDirectId(q)
            if (directId && !mapped.some((n) => n.id === directId)) {
              try {
                const direct = await request<Note>('/notes/' + directId, { signal: abort.signal })
                const matchProj = !projectFilter || direct.projects?.some((p) => String(p.id) === projectFilter)
                if (direct && !direct.archived && matchProj) {
                  mapped = [noteToGrantItem(direct), ...mapped]
                }
              } catch {
                // Ignore missing direct ID
              }
            }
          }
          if (!abort.signal.aborted) {
            setCandidates((old) => {
              if (offset === 0) return mapped
              const seen = new Set(old.map((x) => x.id))
              return [...old, ...mapped.filter((x) => !seen.has(x.id))]
            })
            setTotal(page.total)
            setHasMore(page.hasMore)
          }
        } catch {
          if (!abort.signal.aborted) setError(true)
        } finally {
          if (!abort.signal.aborted) setLoading(false)
        }
      })()
    }, offset === 0 ? 180 : 0)
    return () => {
      clearTimeout(timer)
      abort.abort()
    }
  }, [value.wildcard, query, projectFilter, offset, epoch])

  const selectedItems = value.wildcard ? [] : value.items
  const selectedIds = new Set(selectedItems.map((x) => x.id))
  const atLimit = selectedItems.length >= MAX_GRANT_IDS

  function toggle(item: NoteGrantItem) {
    if (value.wildcard) return
    if (selectedIds.has(item.id)) {
      onChange({ wildcard: false, items: value.items.filter((x) => x.id !== item.id) })
      return
    }
    if (value.items.length >= MAX_GRANT_IDS) return
    onChange({ wildcard: false, items: [...value.items, item] })
  }

  function resetSearch(nextQuery: string, nextProject: string) {
    setQuery(nextQuery)
    setProjectFilter(nextProject)
    setOffset(0)
    setCandidates([])
  }

  return (
    <div className="ib-grant-box" data-testid="grant-notes-picker">
      <div className="ib-grant-head">
        <strong>{t('便签授权范围')}</strong>
        <span className="ib-grant-count">
          {value.wildcard ? t('全部未归档便签 (*)') : t('已选 {n} / {max}', { n: selectedItems.length, max: MAX_GRANT_IDS })}
        </span>
      </div>
      <p className="ib-grant-hint">
        {hasWrite
          ? t('默认包含此 Agent 自己创建的未归档便签；勾选额外便签后，该 Agent 可读取、新建并更新自己创建及已显式授权的便签。')
          : t('默认包含此 Agent 自己创建的未归档便签；勾选额外便签后，该 Agent 才可读取对应既有便签。')}
      </p>

      <WildcardSection
        wildcard={value.wildcard}
        testId="grant-notes-wildcard"
        enableLabel={t('改为授权全部未归档便签 (*)')}
        disableLabel={t('改回显式选择')}
        warningText={t('已启用全部未归档便签 (*)：该令牌可访问现有及未来新增的全部未归档便签（含项目资料）。')}
        confirmText={t('全部未归档便签 (*) 会扩大到所有现有与未来新增的未归档便签，确定要启用全量授权吗？')}
        onEnable={() => onChange({ wildcard: true })}
        onDisable={() => onChange({ wildcard: false, items: [] })}
      />

      {!value.wildcard && (
        <>
          <div className="ib-grant-selected" aria-label={t('已选额外便签')}>
            <div className="ib-grant-subhead">
              <span>{t('已选额外便签')}</span>
              {selectedItems.length > 0 && (
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  disabled={disabled}
                  onClick={() => onChange({ wildcard: false, items: [] })}
                >
                  {t('清空')}
                </button>
              )}
            </div>
            {selectedItems.length === 0 ? (
              <div className="ib-grant-empty">{t('尚未选择额外便签（默认仅访问自己创建的便签）')}</div>
            ) : (
              <ul className="ib-grant-chips">
                {selectedItems.map((item) => (
                  <li key={item.id} className="ib-grant-chip" data-testid={`selected-note-${item.id}`}>
                    <div className="ib-grant-chip-body">
                      <span className="ib-grant-chip-title">
                        <span className="ib-grant-id">#{item.id}</span> {item.title}
                      </span>
                      <span className="ib-grant-chip-meta">
                        {item.scope === 'project_only' && (
                          <span className="ib-badge is-project-only">{t('项目资料')}</span>
                        )}
                        {item.projects.map((p) => (
                          <span key={p.id} className={`ib-badge${p.archived ? ' is-muted' : ''}`}>
                            #{p.id} {p.name}
                          </span>
                        ))}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="ib-grant-chip-remove"
                      disabled={disabled}
                      aria-label={t('移除便签 #{id}', { id: item.id })}
                      onClick={() => toggle(item)}
                    >
                      <X size={13} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="ib-grant-search">
            <div className="ib-grant-controls">
              <label className="ib-grant-search-field">
                <span className="sr-only">{t('搜索便签标题、正文或 ID')}</span>
                <Search size={14} className="ib-grant-search-ico" aria-hidden="true" />
                <input
                  type="search"
                  className="input"
                  value={query}
                  disabled={disabled}
                  maxLength={200}
                  placeholder={t('搜索便签标题、正文或 ID')}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.preventDefault()
                  }}
                  onChange={(e) => resetSearch(e.target.value, projectFilter)}
                />
              </label>
              <select
                className="input ib-grant-proj-filter"
                aria-label={t('按项目筛选候选便签')}
                value={projectFilter}
                disabled={disabled}
                onChange={(e) => resetSearch(query, e.target.value)}
              >
                <option value="">{t('全部项目')}</option>
                {projects.map((p) => (
                  <option key={p.id} value={String(p.id)}>
                    #{p.id} {p.name}
                  </option>
                ))}
              </select>
            </div>
            <p className="ib-grant-hint">
              {t('项目筛选仅用于查找候选；必须显式勾选便签才会授权，不会自动授权整个项目的资料（项目资料收纳 ≠ 授权）。')}
            </p>
            {atLimit && (
              <div className="ib-grant-warn" role="status">
                {t('已达单令牌额外便签上限（200 条），请移除后再添加。')}
              </div>
            )}
            <div className="ib-grant-candidates" role="list" aria-label={t('候选便签')}>
              {candidates.map((item) => {
                const checked = selectedIds.has(item.id)
                const locked = disabled || (!checked && atLimit)
                return (
                  <label
                    key={item.id}
                    role="listitem"
                    className={`ib-grant-option${checked ? ' is-selected' : ''}`}
                    data-testid={`candidate-note-${item.id}`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={locked}
                      onChange={() => toggle(item)}
                    />
                    <span className="ib-grant-option-body">
                      <span className="ib-grant-option-title">
                        <span className="ib-grant-id">#{item.id}</span> {item.title}
                      </span>
                      <span className="ib-grant-option-meta">
                        {item.scope === 'project_only' && (
                          <span className="ib-badge is-project-only">{t('项目资料')}</span>
                        )}
                        {item.projects.length > 0
                          ? item.projects.map((p) => (
                              <span key={p.id} className={`ib-badge${p.archived ? ' is-muted' : ''}`}>
                                #{p.id} {p.name}
                              </span>
                            ))
                          : <span className="ib-grant-muted">{t('未关联项目')}</span>}
                      </span>
                    </span>
                  </label>
                )
              })}
              {loading && <div className="ib-grant-empty">{t('加载中…')}</div>}
              {!loading && error && (
                <div className="ib-grant-empty">
                  {t('候选加载失败')} {' '}
                  <button type="button" className="btn btn-sm" onClick={() => setEpoch((n) => n + 1)}>
                    {t('重试')}
                  </button>
                </div>
              )}
              {!loading && !error && candidates.length === 0 && (
                <div className="ib-grant-empty">{t('没有匹配的未归档便签')}</div>
              )}
            </div>
            {hasMore && !loading && (
              <div className="ib-grant-more">
                <button type="button" className="btn btn-sm" disabled={disabled} onClick={() => setOffset(candidates.length)}>
                  {t('加载更多（共 {n} 条）', { n: total })}
                </button>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )
}

export function ProjectGrantPicker({
  value,
  onChange,
  disabled,
}: {
  value: GrantRange<ProjectGrantItem>
  onChange: (next: GrantRange<ProjectGrantItem>) => void
  disabled?: boolean
}) {
  const [query, setQuery] = useState('')
  const [candidates, setCandidates] = useState<ProjectGrantItem[]>([])
  const [cursor, setCursor] = useState('')
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)
  const [epoch, setEpoch] = useState(0)

  useEffect(() => {
    if (value.wildcard) return
    const abort = new AbortController()
    setLoading(true)
    setError(false)
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const q = query.trim()
          const params = new URLSearchParams({ archived: 'false', limit: '20' })
          if (q) params.set('q', q)
          if (cursor) params.set('cursor', cursor)
          const data = await request<{
            items: Array<{ id: number; name: string; archived?: boolean; counts?: { note?: number; task?: number } }>
            nextCursor: string | null
          }>('/projects?' + params.toString(), { signal: abort.signal })
          let mapped: ProjectGrantItem[] = data.items.map((p) => ({
            id: p.id,
            name: p.name,
            archived: p.archived,
            counts: p.counts,
          }))
          if (!cursor) {
            const directId = parseDirectId(q)
            if (directId && !mapped.some((p) => p.id === directId)) {
              try {
                const direct = await request<{ id: number; name: string; archived?: boolean; counts?: { note?: number; task?: number } }>(
                  '/projects/' + directId,
                  { signal: abort.signal },
                )
                if (direct && !direct.archived) {
                  mapped = [{ id: direct.id, name: direct.name, archived: direct.archived, counts: direct.counts }, ...mapped]
                }
              } catch {
                // Ignore missing direct ID
              }
            }
          }
          if (!abort.signal.aborted) {
            setCandidates((old) => {
              if (!cursor) return mapped
              const seen = new Set(old.map((x) => x.id))
              return [...old, ...mapped.filter((x) => !seen.has(x.id))]
            })
            setNextCursor(data.nextCursor)
          }
        } catch {
          if (!abort.signal.aborted) setError(true)
        } finally {
          if (!abort.signal.aborted) setLoading(false)
        }
      })()
    }, cursor ? 0 : 180)
    return () => {
      clearTimeout(timer)
      abort.abort()
    }
  }, [value.wildcard, query, cursor, epoch])

  const selectedItems = value.wildcard ? [] : value.items
  const selectedIds = new Set(selectedItems.map((x) => x.id))
  const atLimit = selectedItems.length >= MAX_GRANT_IDS

  function toggle(item: ProjectGrantItem) {
    if (value.wildcard) return
    if (selectedIds.has(item.id)) {
      onChange({ wildcard: false, items: value.items.filter((x) => x.id !== item.id) })
      return
    }
    if (value.items.length >= MAX_GRANT_IDS) return
    onChange({ wildcard: false, items: [...value.items, item] })
  }

  return (
    <div className="ib-grant-box" data-testid="grant-projects-picker">
      <div className="ib-grant-head">
        <strong>{t('项目授权范围')}</strong>
        <span className="ib-grant-count">
          {value.wildcard ? t('全部活跃项目 (*)') : t('已选 {n} / {max}', { n: selectedItems.length, max: MAX_GRANT_IDS })}
        </span>
      </div>
      <p className="ib-grant-hint">
        {t('留空仅限显式授权项目。加入项目不会扩大其他资源权限。')}
      </p>

      <WildcardSection
        wildcard={value.wildcard}
        testId="grant-projects-wildcard"
        enableLabel={t('改为授权全部活跃项目 (*)')}
        disableLabel={t('改回显式选择')}
        warningText={t('已启用全部活跃项目 (*)：该令牌可查看现有及未来新增的全部活跃项目（仍不扩大项目内资源权限）。')}
        confirmText={t('全部活跃项目 (*) 会授予所有现有与未来新增项目的只读访问权，确定要启用吗？')}
        onEnable={() => onChange({ wildcard: true })}
        onDisable={() => onChange({ wildcard: false, items: [] })}
      />

      {!value.wildcard && (
        <>
          <div className="ib-grant-selected" aria-label={t('已选项目')}>
            <div className="ib-grant-subhead">
              <span>{t('已选项目')}</span>
              {selectedItems.length > 0 && (
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  disabled={disabled}
                  onClick={() => onChange({ wildcard: false, items: [] })}
                >
                  {t('清空')}
                </button>
              )}
            </div>
            {selectedItems.length === 0 ? (
              <div className="ib-grant-empty">{t('尚未选择项目（projects:read 暂不会返回任何项目）')}</div>
            ) : (
              <ul className="ib-grant-chips">
                {selectedItems.map((item) => (
                  <li key={item.id} className="ib-grant-chip" data-testid={`selected-project-${item.id}`}>
                    <span className="ib-grant-chip-title">
                      <span className="ib-grant-id">#{item.id}</span> {item.name}
                    </span>
                    <button
                      type="button"
                      className="ib-grant-chip-remove"
                      disabled={disabled}
                      aria-label={t('移除项目 #{id}', { id: item.id })}
                      onClick={() => toggle(item)}
                    >
                      <X size={13} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="ib-grant-search">
            <label className="ib-grant-search-field">
              <span className="sr-only">{t('搜索项目名称或 ID')}</span>
              <Search size={14} className="ib-grant-search-ico" aria-hidden="true" />
              <input
                type="search"
                className="input"
                value={query}
                disabled={disabled}
                maxLength={200}
                placeholder={t('搜索项目名称或 ID')}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.preventDefault()
                }}
                onChange={(e) => {
                  setQuery(e.target.value)
                  setCursor('')
                  setCandidates([])
                }}
              />
            </label>
            {atLimit && (
              <div className="ib-grant-warn" role="status">
                {t('已达单令牌项目上限（200 个），请移除后再添加。')}
              </div>
            )}
            <div className="ib-grant-candidates" role="list" aria-label={t('候选项目')}>
              {candidates.map((item) => {
                const checked = selectedIds.has(item.id)
                const locked = disabled || (!checked && atLimit)
                return (
                  <label
                    key={item.id}
                    role="listitem"
                    className={`ib-grant-option${checked ? ' is-selected' : ''}`}
                    data-testid={`candidate-project-${item.id}`}
                  >
                    <input type="checkbox" checked={checked} disabled={locked} onChange={() => toggle(item)} />
                    <span className="ib-grant-option-body">
                      <span className="ib-grant-option-title">
                        <span className="ib-grant-id">#{item.id}</span> {item.name}
                      </span>
                      {item.counts && (
                        <span className="ib-grant-option-meta ib-grant-muted">
                          {t('便签 {n} · 任务 {m}', { n: item.counts.note ?? 0, m: item.counts.task ?? 0 })}
                        </span>
                      )}
                    </span>
                  </label>
                )
              })}
              {loading && <div className="ib-grant-empty">{t('加载中…')}</div>}
              {!loading && error && (
                <div className="ib-grant-empty">
                  {t('候选加载失败')} {' '}
                  <button type="button" className="btn btn-sm" onClick={() => setEpoch((n) => n + 1)}>
                    {t('重试')}
                  </button>
                </div>
              )}
              {!loading && !error && candidates.length === 0 && (
                <div className="ib-grant-empty">{t('没有匹配的活跃项目')}</div>
              )}
            </div>
            {nextCursor && !loading && (
              <div className="ib-grant-more">
                <button type="button" className="btn btn-sm" disabled={disabled} onClick={() => setCursor(nextCursor)}>
                  {t('加载更多')}
                </button>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )
}

export function TaskGrantPicker({
  value,
  onChange,
  disabled,
}: {
  value: GrantRange<TaskGrantItem>
  onChange: (next: GrantRange<TaskGrantItem>) => void
  disabled?: boolean
}) {
  const [query, setQuery] = useState('')
  const [candidates, setCandidates] = useState<TaskGrantItem[]>([])
  const [cursor, setCursor] = useState('')
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)
  const [epoch, setEpoch] = useState(0)

  useEffect(() => {
    if (value.wildcard) return
    const abort = new AbortController()
    setLoading(true)
    setError(false)
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const q = query.trim()
          const params = new URLSearchParams({ view: 'all', limit: '20' })
          if (q) params.set('q', q)
          if (cursor) params.set('cursor', cursor)
          const data = await request<{
            items: Array<{ id: number; title: string; status: string; projectId?: number | null; projectName?: string | null }>
            nextCursor: string | null
          }>('/tasks?' + params.toString(), { signal: abort.signal })
          let mapped: TaskGrantItem[] = data.items.map((row) => ({
            id: row.id,
            title: row.title,
            status: row.status,
            projectId: row.projectId ?? null,
            projectName: row.projectName ?? null,
          }))
          if (!cursor) {
            const directId = parseDirectId(q)
            if (directId && !mapped.some((row) => row.id === directId)) {
              try {
                const direct = await request<{ id: number; title: string; status: string; projectId?: number | null; projectName?: string | null }>(
                  '/tasks/' + directId,
                  { signal: abort.signal },
                )
                if (direct) {
                  mapped = [{
                    id: direct.id,
                    title: direct.title,
                    status: direct.status,
                    projectId: direct.projectId ?? null,
                    projectName: direct.projectName ?? null,
                  }, ...mapped]
                }
              } catch {
                // Ignore missing direct ID
              }
            }
          }
          if (!abort.signal.aborted) {
            setCandidates((old) => {
              if (!cursor) return mapped
              const seen = new Set(old.map((x) => x.id))
              return [...old, ...mapped.filter((x) => !seen.has(x.id))]
            })
            setNextCursor(data.nextCursor)
          }
        } catch {
          if (!abort.signal.aborted) setError(true)
        } finally {
          if (!abort.signal.aborted) setLoading(false)
        }
      })()
    }, cursor ? 0 : 180)
    return () => {
      clearTimeout(timer)
      abort.abort()
    }
  }, [value.wildcard, query, cursor, epoch])

  const selectedItems = value.wildcard ? [] : value.items
  const selectedIds = new Set(selectedItems.map((x) => x.id))
  const atLimit = selectedItems.length >= MAX_GRANT_IDS

  function toggle(item: TaskGrantItem) {
    if (value.wildcard) return
    if (selectedIds.has(item.id)) {
      onChange({ wildcard: false, items: value.items.filter((x) => x.id !== item.id) })
      return
    }
    if (value.items.length >= MAX_GRANT_IDS) return
    onChange({ wildcard: false, items: [...value.items, item] })
  }

  return (
    <div className="ib-grant-box" data-testid="grant-tasks-picker">
      <div className="ib-grant-head">
        <strong>{t('任务授权范围')}</strong>
        <span className="ib-grant-count">
          {value.wildcard ? t('全部任务 (*)') : t('已选 {n} / {max}', { n: selectedItems.length, max: MAX_GRANT_IDS })}
        </span>
      </div>
      <p className="ib-grant-hint">{t('留空仅限自己创建或当前指派的任务。')}</p>

      <WildcardSection
        wildcard={value.wildcard}
        testId="grant-tasks-wildcard"
        enableLabel={t('改为授权全部任务 (*)')}
        disableLabel={t('改回显式选择')}
        warningText={t('已启用全部任务 (*)：该令牌可访问现有及未来新增的全部任务。')}
        confirmText={t('全部任务 (*) 会授予所有现有与未来新增任务的访问权，确定要启用全量授权吗？')}
        onEnable={() => onChange({ wildcard: true })}
        onDisable={() => onChange({ wildcard: false, items: [] })}
      />

      {!value.wildcard && (
        <>
          <div className="ib-grant-selected" aria-label={t('已选额外任务')}>
            <div className="ib-grant-subhead">
              <span>{t('已选额外任务')}</span>
              {selectedItems.length > 0 && (
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  disabled={disabled}
                  onClick={() => onChange({ wildcard: false, items: [] })}
                >
                  {t('清空')}
                </button>
              )}
            </div>
            {selectedItems.length === 0 ? (
              <div className="ib-grant-empty">{t('尚未选择额外任务（仅访问自己创建或指派的任务）')}</div>
            ) : (
              <ul className="ib-grant-chips">
                {selectedItems.map((item) => (
                  <li key={item.id} className="ib-grant-chip" data-testid={`selected-task-${item.id}`}>
                    <div className="ib-grant-chip-body">
                      <span className="ib-grant-chip-title">
                        <span className="ib-grant-id">#{item.id}</span> {item.title}
                      </span>
                      <span className="ib-grant-chip-meta">
                        <span className="ib-badge">{taskState(item.status)}</span>
                        {item.projectName && (
                          <span className="ib-badge is-muted">
                            {item.projectId ? `#${item.projectId} ` : ''}{item.projectName}
                          </span>
                        )}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="ib-grant-chip-remove"
                      disabled={disabled}
                      aria-label={t('移除任务 #{id}', { id: item.id })}
                      onClick={() => toggle(item)}
                    >
                      <X size={13} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="ib-grant-search">
            <label className="ib-grant-search-field">
              <span className="sr-only">{t('搜索任务标题或 ID')}</span>
              <Search size={14} className="ib-grant-search-ico" aria-hidden="true" />
              <input
                type="search"
                className="input"
                value={query}
                disabled={disabled}
                maxLength={200}
                placeholder={t('搜索任务标题或 ID')}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.preventDefault()
                }}
                onChange={(e) => {
                  setQuery(e.target.value)
                  setCursor('')
                  setCandidates([])
                }}
              />
            </label>
            {atLimit && (
              <div className="ib-grant-warn" role="status">
                {t('已达单令牌额外任务上限（200 个），请移除后再添加。')}
              </div>
            )}
            <div className="ib-grant-candidates" role="list" aria-label={t('候选任务')}>
              {candidates.map((item) => {
                const checked = selectedIds.has(item.id)
                const locked = disabled || (!checked && atLimit)
                return (
                  <label
                    key={item.id}
                    role="listitem"
                    className={`ib-grant-option${checked ? ' is-selected' : ''}`}
                    data-testid={`candidate-task-${item.id}`}
                  >
                    <input type="checkbox" checked={checked} disabled={locked} onChange={() => toggle(item)} />
                    <span className="ib-grant-option-body">
                      <span className="ib-grant-option-title">
                        <span className="ib-grant-id">#{item.id}</span> {item.title}
                      </span>
                      <span className="ib-grant-option-meta">
                        <span className="ib-badge">{taskState(item.status)}</span>
                        {item.projectName && (
                          <span className="ib-badge is-muted">
                            {item.projectId ? `#${item.projectId} ` : ''}{item.projectName}
                          </span>
                        )}
                      </span>
                    </span>
                  </label>
                )
              })}
              {loading && <div className="ib-grant-empty">{t('加载中…')}</div>}
              {!loading && error && (
                <div className="ib-grant-empty">
                  {t('候选加载失败')} {' '}
                  <button type="button" className="btn btn-sm" onClick={() => setEpoch((n) => n + 1)}>
                    {t('重试')}
                  </button>
                </div>
              )}
              {!loading && !error && candidates.length === 0 && (
                <div className="ib-grant-empty">{t('没有匹配的任务')}</div>
              )}
            </div>
            {nextCursor && !loading && (
              <div className="ib-grant-more">
                <button type="button" className="btn btn-sm" disabled={disabled} onClick={() => setCursor(nextCursor)}>
                  {t('加载更多')}
                </button>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )
}
