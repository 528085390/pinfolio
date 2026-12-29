import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, X } from 'lucide-react'
import {
  ALLOWED_SORTS_BY_KIND,
  ASSET_EXPIRY_PRESETS,
  ASSET_VIEW_STATUSES,
  DEFAULT_SORT_BY_KIND,
  INBOX_DATE_PRESETS,
  INBOX_VIEW_PRIORITIES,
  INBOX_VIEW_SOURCES,
  INBOX_VIEW_STATUSES,
  MONITOR_VIEW_STATES,
  MONITOR_VIEW_TYPES,
  TASK_DUE_PRESETS,
  TASK_VIEW_PRIORITIES,
  TASK_VIEW_STATUSES,
  VIEW_ICON_KEYS,
  type AssetViewFilter,
  type InboxViewFilter,
  type MonitorViewFilter,
  type NoteViewFilter,
  type SavedViewDto,
  type TaskViewFilter,
  type ViewFilter,
  type ViewIconKey,
  type ViewResourceKind,
  type ViewResultResponse,
} from '../../shared/views'
import { request, type Tag } from '../lib/api'
import { t } from '../lib/i18n'
import {
  datePresetLabel,
  formatWindowSummary,
  issueLabel,
  monitorStateLabel,
  resourceKindLabel,
  sortLabel,
  VIEW_ICON_COMPONENTS,
  viewItemLabel,
  viewsApi,
} from '../lib/views'
import { taskPriorities, taskState } from '../lib/workflow'
import { Modal } from './ui'

type ProjectOpt = { id: number; name: string; archived?: boolean }
type AgentOpt = { id: number; name: string }

function toggleIn<T extends string | number>(arr: T[] | undefined, value: T): T[] | undefined {
  const next = arr ? [...arr] : []
  const idx = next.indexOf(value)
  if (idx >= 0) next.splice(idx, 1)
  else next.push(value)
  return next.length ? next : undefined
}

export function ViewEditorModal({
  open,
  resourceKind,
  editing,
  initialFilter,
  initialSort,
  tags = [],
  onClose,
  onSaved,
}: {
  open: boolean
  resourceKind: ViewResourceKind
  editing?: SavedViewDto | null
  initialFilter?: ViewFilter
  initialSort?: string
  tags?: Tag[]
  onClose: () => void
  onSaved: (view: SavedViewDto) => void
}) {
  const [name, setName] = useState('')
  const [icon, setIcon] = useState<ViewIconKey | null>(null)
  const [pinned, setPinned] = useState(false)
  const [favorite, setFavorite] = useState(false)
  const [sort, setSort] = useState(DEFAULT_SORT_BY_KIND[resourceKind])
  const [filter, setFilter] = useState<ViewFilter>({})
  const [version, setVersion] = useState<number>(1)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)

  const [projects, setProjects] = useState<ProjectOpt[]>([])
  const [agents, setAgents] = useState<AgentOpt[]>([])
  const [preview, setPreview] = useState<Omit<ViewResultResponse, 'view'> | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState('')
  const previewSeq = useRef(0)

  useEffect(() => {
    if (!open) return
    setName(editing?.name ?? '')
    setIcon(editing?.icon ?? null)
    setPinned(editing?.pinned ?? false)
    setFavorite(editing?.favorite ?? false)
    setSort(editing?.sort ?? initialSort ?? DEFAULT_SORT_BY_KIND[resourceKind])
    setFilter(editing?.filter ? structuredClone(editing.filter) : initialFilter ? structuredClone(initialFilter) : {})
    setVersion(editing?.version ?? 1)
    setError('')
    setConflict(false)
    setPreview(null)
    setPreviewError('')
  }, [open, editing, resourceKind, initialFilter, initialSort])

  useEffect(() => {
    if (!open) return
    let active = true
    if (resourceKind === 'task') {
      request<ProjectOpt[] | { items: ProjectOpt[] }>('/projects')
        .then((res) => { if (active) setProjects(Array.isArray(res) ? res : (res.items ?? [])) })
        .catch(() => {})
      request<ProjectOpt[] | { items: ProjectOpt[] }>('/projects?archived=true')
        .then((res) => {
          if (!active) return
          const archived = Array.isArray(res) ? res : (res.items ?? [])
          setProjects((prev) => {
            const seen = new Set(prev.map((p) => p.id))
            return [...prev, ...archived.filter((p) => !seen.has(p.id)).map((p) => ({ ...p, archived: true }))]
          })
        })
        .catch(() => {})
    }
    if (resourceKind === 'task' || resourceKind === 'inbox') {
      request<{ items: AgentOpt[] }>('/auth/agents?limit=50')
        .then((res) => { if (active) setAgents(res.items ?? []) })
        .catch(() => {})
    }
    return () => { active = false }
  }, [open, resourceKind])

  useEffect(() => {
    if (!open) return
    const ctrl = new AbortController()
    const seq = ++previewSeq.current
    const timer = setTimeout(() => {
      setPreviewLoading(true)
      setPreviewError('')
      viewsApi.preview({ resourceKind, filter, sort, limit: 5 }, ctrl.signal)
        .then((res) => {
          if (seq !== previewSeq.current) return
          setPreview(res)
        })
        .catch((err: unknown) => {
          if (ctrl.signal.aborted || seq !== previewSeq.current) return
          setPreviewError((err as Error)?.message || t('预览失败'))
        })
        .finally(() => {
          if (seq === previewSeq.current) setPreviewLoading(false)
        })
    }, 220)
    return () => {
      clearTimeout(timer)
      ctrl.abort()
    }
  }, [open, resourceKind, filter, sort])

  async function save(asCopy: boolean) {
    const trimmed = name.trim()
    if (!trimmed) {
      setError(t('请填写视图名称'))
      return
    }
    setSaving(true)
    setError('')
    setConflict(false)
    try {
      const saved = editing && !asCopy
        ? await viewsApi.update(editing.id, { version, name: trimmed, icon, filter, sort, pinned, favorite })
        : await viewsApi.create({
            name: asCopy && editing && trimmed === editing.name ? trimmed + ' (Copy)' : trimmed,
            icon,
            resourceKind,
            filter,
            sort,
            pinned,
            favorite,
          })
      onSaved(saved)
      onClose()
    } catch (err) {
      const status = (err as { status?: number })?.status
      if (status === 409) {
        setConflict(true)
        setError(t('该视图已被其他操作修改，请刷新最新内容后再保存。'))
      } else {
        setError((err as Error)?.message || t('保存失败'))
      }
    } finally {
      setSaving(false)
    }
  }

  async function reloadLatest() {
    if (!editing) return
    try {
      const latest = await viewsApi.get(editing.id)
      setVersion(latest.version)
      setConflict(false)
      setError(t('已同步最新版本 v{v}，请核对当前条件后重新保存。', { v: latest.version }))
    } catch (err) {
      setError((err as Error)?.message || t('刷新失败'))
    }
  }

  const tf = filter as TaskViewFilter
  const nf = filter as NoteViewFilter
  const ibf = filter as InboxViewFilter
  const af = filter as AssetViewFilter
  const mf = filter as MonitorViewFilter

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={editing
        ? t('编辑{kind}视图', { kind: resourceKindLabel(resourceKind) })
        : t('保存{kind}视图', { kind: resourceKindLabel(resourceKind) })}
    >
      <div className="sv-form">
        {error && (
          <div className="sv-banner is-error" role="alert">
            <AlertTriangle size={15} />
            <span style={{ flex: 1 }}>{error}</span>
            {conflict && editing && (
              <button type="button" className="btn btn-sm" onClick={reloadLatest}>{t('刷新版本')}</button>
            )}
          </div>
        )}

        <label>
          {t('视图名称')}
          <input
            className="input"
            maxLength={120}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t('例如：本周高优待办')}
            aria-label={t('视图名称')}
          />
        </label>

        <div>
          <span style={{ fontSize: 13, color: 'var(--ink-2)', display: 'block', marginBottom: 6 }}>{t('可选图标')}</span>
          <div className="sv-icons">
            <button type="button" className={'sv-icon-btn' + (icon === null ? ' is-on' : '')} onClick={() => setIcon(null)} aria-label={t('无图标')}>
              <X size={15} />
            </button>
            {VIEW_ICON_KEYS.map((key) => {
              const Icon = VIEW_ICON_COMPONENTS[key]
              return (
                <button
                  key={key}
                  type="button"
                  className={'sv-icon-btn' + (icon === key ? ' is-on' : '')}
                  onClick={() => setIcon(key)}
                  aria-label={key}
                >
                  <Icon size={15} />
                </button>
              )
            })}
          </div>
        </div>

        <div className="sv-row">
          <label>
            {t('排序方式')}
            <select className="input" value={sort} onChange={(e) => setSort(e.target.value)}>
              {ALLOWED_SORTS_BY_KIND[resourceKind].map((s) => (
                <option key={s} value={s}>{sortLabel(s)}</option>
              ))}
            </select>
          </label>
          <div style={{ display: 'flex', alignItems: 'flex-end', gap: 10 }}>
            <button type="button" className={'sv-toggle' + (pinned ? ' is-on' : '')} onClick={() => setPinned((v) => !v)}>
              {t('置顶')}
            </button>
            <button type="button" className={'sv-toggle' + (favorite ? ' is-on' : '')} onClick={() => setFavorite((v) => !v)}>
              {t('收藏')}
            </button>
          </div>
        </div>

        {/* 任务筛选 */}
        {resourceKind === 'task' && (
          <>
            <div>
              <span style={{ fontSize: 13, color: 'var(--ink-2)', display: 'block', marginBottom: 4 }}>{t('状态')}</span>
              <div className="sv-toggle-group">
                {TASK_VIEW_STATUSES.map((s) => (
                  <button key={s} type="button" className={'sv-toggle' + (tf.statuses?.includes(s) ? ' is-on' : '')}
                    onClick={() => setFilter({ ...tf, statuses: toggleIn(tf.statuses, s) })}>
                    {taskState(s)}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <span style={{ fontSize: 13, color: 'var(--ink-2)', display: 'block', marginBottom: 4 }}>{t('优先级')}</span>
              <div className="sv-toggle-group">
                {TASK_VIEW_PRIORITIES.map((p) => (
                  <button key={p} type="button" className={'sv-toggle' + (tf.priorities?.includes(p) ? ' is-on' : '')}
                    onClick={() => setFilter({ ...tf, priorities: toggleIn(tf.priorities, p) })}>
                    {taskPriorities()[p]}
                  </button>
                ))}
              </div>
            </div>
            <div className="sv-row">
              <label>
                {t('负责人')}
                <select className="input" value={!tf.assignee ? '' : tf.assignee.kind === 'owner' ? 'owner' : 'agent:' + tf.assignee.id}
                  onChange={(e) => {
                    const v = e.target.value
                    setFilter({
                      ...tf,
                      assignee: !v ? undefined : v === 'owner' ? { kind: 'owner' } : { kind: 'agent', id: Number(v.slice(6)) },
                    })
                  }}>
                  <option value="">{t('不限')}</option>
                  <option value="owner">{t('自己')}</option>
                  {agents.map((a) => <option key={a.id} value={'agent:' + a.id}>{a.name} #{a.id}</option>)}
                </select>
              </label>
              <label>
                {t('项目')}
                <select className="input" value={tf.projectId ?? ''}
                  onChange={(e) => setFilter({ ...tf, projectId: e.target.value ? Number(e.target.value) : undefined })}>
                  <option value="">{t('不限')}</option>
                  {tf.projectId !== undefined && !projects.some((p) => p.id === tf.projectId) && (
                    <option value={tf.projectId}>{t('项目 #{id}（已删除）', { id: tf.projectId })}</option>
                  )}
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>{p.name}{p.archived ? ` (${t('已归档')})` : ''}</option>
                  ))}
                </select>
              </label>
            </div>
            <div className="sv-row">
              <label>
                {t('期限模式')}
                <select className="input" value={tf.dueMode ?? ''}
                  onChange={(e) => {
                    const mode = e.target.value as '' | 'relative' | 'fixed'
                    const rest = { ...tf }
                    delete rest.dueMode; delete rest.duePreset; delete rest.dueFrom; delete rest.dueTo
                    if (mode === 'relative') setFilter({ ...rest, dueMode: 'relative', duePreset: 'next7d' })
                    else if (mode === 'fixed') setFilter({ ...rest, dueMode: 'fixed', dueFrom: new Date().toISOString().slice(0, 10) })
                    else setFilter(rest)
                  }}>
                  <option value="">{t('不限')}</option>
                  <option value="relative">{t('动态相对时间')}</option>
                  <option value="fixed">{t('固定起止日期')}</option>
                </select>
              </label>
              {tf.dueMode === 'relative' && (
                <label>
                  {t('相对期限')}
                  <select className="input" value={tf.duePreset ?? 'today'}
                    onChange={(e) => setFilter({ ...tf, dueMode: 'relative', duePreset: e.target.value as TaskViewFilter['duePreset'], dueFrom: undefined, dueTo: undefined })}>
                    {TASK_DUE_PRESETS.map((p) => <option key={p} value={p}>{datePresetLabel(p)}</option>)}
                  </select>
                </label>
              )}
            </div>
            {tf.dueMode === 'fixed' && (
              <div className="sv-row">
                <label>
                  {t('起始日期')}
                  <input className="input" type="date" value={tf.dueFrom ?? ''}
                    onChange={(e) => setFilter({ ...tf, dueMode: 'fixed', duePreset: undefined, dueFrom: e.target.value || undefined })} />
                </label>
                <label>
                  {t('结束日期')}
                  <input className="input" type="date" value={tf.dueTo ?? ''}
                    onChange={(e) => setFilter({ ...tf, dueMode: 'fixed', duePreset: undefined, dueTo: e.target.value || undefined })} />
                </label>
              </div>
            )}
            <label>
              {t('关键词')}
              <input className="input" maxLength={200} value={tf.q ?? ''}
                onChange={(e) => setFilter({ ...tf, q: e.target.value || undefined })} />
            </label>
          </>
        )}

        {/* 便签筛选 */}
        {resourceKind === 'note' && (
          <>
            <div>
              <span style={{ fontSize: 13, color: 'var(--ink-2)', display: 'block', marginBottom: 4 }}>{t('标签')}</span>
              <div className="sv-toggle-group">
                {tags.map((tg) => (
                  <button key={tg.id} type="button" className={'sv-toggle' + (nf.tagIds?.includes(tg.id) ? ' is-on' : '')}
                    onClick={() => setFilter({ ...nf, tagIds: toggleIn(nf.tagIds, tg.id) })}>
                    #{tg.name}
                  </button>
                ))}
                {(nf.tagIds ?? []).filter((id) => !tags.some((tg) => tg.id === id)).map((id) => (
                  <button key={id} type="button" className="sv-toggle is-on"
                    onClick={() => setFilter({ ...nf, tagIds: toggleIn(nf.tagIds, id) })}>
                    {t('已删除标签 #{id}', { id })} ×
                  </button>
                ))}
              </div>
            </div>
            <div className="sv-row">
              <label>
                {t('归档状态')}
                <select className="input" value={nf.archived ?? '0'}
                  onChange={(e) => setFilter({ ...nf, archived: e.target.value as '0' | '1' | 'all' })}>
                  <option value="0">{t('未归档')}</option>
                  <option value="1">{t('已归档')}</option>
                  <option value="all">{t('全部')}</option>
                </select>
              </label>
              <label>
                {t('显示范围')}
                <select className="input" value={nf.scope ?? 'all'}
                  onChange={(e) => {
                    const v = e.target.value as 'normal' | 'project_only' | 'all'
                    setFilter({ ...nf, scope: v === 'all' ? undefined : v })
                  }}>
                  <option value="all">{t('不限（含项目资料）')}</option>
                  <option value="normal">{t('普通')}</option>
                  <option value="project_only">{t('项目资料')}</option>
                </select>
              </label>
              <label>
                {t('完成状态')}
                <select className="input" value={nf.done ?? 'all'}
                  onChange={(e) => setFilter({ ...nf, done: e.target.value === 'all' ? undefined : e.target.value as '0' | '1' })}>
                  <option value="all">{t('全部')}</option>
                  <option value="0">{t('未完成')}</option>
                  <option value="1">{t('已完成')}</option>
                </select>
              </label>
            </div>
            <div className="sv-toggle-group">
              <button type="button" className={'sv-toggle' + (nf.pinned ? ' is-on' : '')}
                onClick={() => setFilter({ ...nf, pinned: nf.pinned ? undefined : true })}>
                {t('仅看置顶')}
              </button>
            </div>
            <label>
              {t('关键词')}
              <input className="input" maxLength={200} value={nf.q ?? ''}
                onChange={(e) => setFilter({ ...nf, q: e.target.value || undefined })} />
            </label>
          </>
        )}

        {/* 收件箱筛选 */}
        {resourceKind === 'inbox' && (
          <>
            <div className="sv-row">
              <label>
                {t('状态')}
                <select className="input" value={ibf.status ?? 'pending'}
                  onChange={(e) => setFilter({ ...ibf, status: e.target.value as InboxViewFilter['status'] })}>
                  {INBOX_VIEW_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
                </select>
              </label>
              <label>
                {t('来源')}
                <select className="input" value={ibf.sourceType ?? ''}
                  onChange={(e) => setFilter({ ...ibf, sourceType: (e.target.value || undefined) as InboxViewFilter['sourceType'] })}>
                  <option value="">{t('不限')}</option>
                  {INBOX_VIEW_SOURCES.map((s) => <option key={s} value={s}>{s}</option>)}
                </select>
              </label>
            </div>
            <div className="sv-row">
              <label>
                {t('优先级')}
                <select className="input" value={ibf.priority ?? ''}
                  onChange={(e) => setFilter({ ...ibf, priority: (e.target.value || undefined) as InboxViewFilter['priority'] })}>
                  <option value="">{t('不限')}</option>
                  {INBOX_VIEW_PRIORITIES.map((p) => <option key={p} value={p}>{p}</option>)}
                </select>
              </label>
              <label>
                {t('标签（逗号分隔）')}
                <input className="input" value={(ibf.tags ?? []).join(', ')}
                  onChange={(e) => {
                    const list = e.target.value.split(/[,，\s]+/).map((s) => s.trim().replace(/^#/, '')).filter(Boolean)
                    setFilter({ ...ibf, tags: list.length ? list : undefined })
                  }} />
              </label>
            </div>
            <div className="sv-row">
              <label>
                {t('收录时间模式')}
                <select className="input" value={ibf.dateMode ?? ''}
                  onChange={(e) => {
                    const mode = e.target.value as '' | 'relative' | 'fixed'
                    const rest = { ...ibf }
                    delete rest.dateMode; delete rest.datePreset; delete rest.dateFrom; delete rest.dateTo
                    if (mode === 'relative') setFilter({ ...rest, dateMode: 'relative', datePreset: 'last7d' })
                    else if (mode === 'fixed') setFilter({ ...rest, dateMode: 'fixed', dateFrom: new Date().toISOString().slice(0, 10) })
                    else setFilter(rest)
                  }}>
                  <option value="">{t('不限')}</option>
                  <option value="relative">{t('动态相对时间')}</option>
                  <option value="fixed">{t('固定起止日期')}</option>
                </select>
              </label>
              {ibf.dateMode === 'relative' && (
                <label>
                  {t('相对范围')}
                  <select className="input" value={ibf.datePreset ?? 'today'}
                    onChange={(e) => setFilter({ ...ibf, dateMode: 'relative', datePreset: e.target.value as InboxViewFilter['datePreset'] })}>
                    {INBOX_DATE_PRESETS.map((p) => <option key={p} value={p}>{datePresetLabel(p)}</option>)}
                  </select>
                </label>
              )}
            </div>
            {ibf.dateMode === 'fixed' && (
              <div className="sv-row">
                <label>{t('起始日期')}<input className="input" type="date" value={ibf.dateFrom ?? ''} onChange={(e) => setFilter({ ...ibf, dateFrom: e.target.value || undefined })} /></label>
                <label>{t('结束日期')}<input className="input" type="date" value={ibf.dateTo ?? ''} onChange={(e) => setFilter({ ...ibf, dateTo: e.target.value || undefined })} /></label>
              </div>
            )}
            <label>
              {t('关键词')}
              <input className="input" maxLength={200} value={ibf.q ?? ''}
                onChange={(e) => setFilter({ ...ibf, q: e.target.value || undefined })} />
            </label>
          </>
        )}

        {/* 资产筛选 */}
        {resourceKind === 'asset' && (
          <>
            <div>
              <span style={{ fontSize: 13, color: 'var(--ink-2)', display: 'block', marginBottom: 4 }}>{t('状态')}</span>
              <div className="sv-toggle-group">
                {ASSET_VIEW_STATUSES.map((s) => (
                  <button key={s} type="button" className={'sv-toggle' + (af.statuses?.includes(s) ? ' is-on' : '')}
                    onClick={() => setFilter({ ...af, statuses: toggleIn(af.statuses, s) })}>
                    {s}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <span style={{ fontSize: 13, color: 'var(--ink-2)', display: 'block', marginBottom: 4 }}>{t('标签')}</span>
              <div className="sv-toggle-group">
                {tags.map((tg) => (
                  <button key={tg.id} type="button" className={'sv-toggle' + (af.tagIds?.includes(tg.id) ? ' is-on' : '')}
                    onClick={() => setFilter({ ...af, tagIds: toggleIn(af.tagIds, tg.id) })}>
                    #{tg.name}
                  </button>
                ))}
                {(af.tagIds ?? []).filter((id) => !tags.some((tg) => tg.id === id)).map((id) => (
                  <button key={id} type="button" className="sv-toggle is-on"
                    onClick={() => setFilter({ ...af, tagIds: toggleIn(af.tagIds, id) })}>
                    {t('已删除标签 #{id}', { id })} ×
                  </button>
                ))}
              </div>
            </div>
            <div className="sv-row">
              <label>
                {t('到期筛选模式')}
                <select className="input" value={af.expiryMode ?? ''}
                  onChange={(e) => {
                    const mode = e.target.value as '' | 'relative' | 'fixed'
                    const rest = { ...af }
                    delete rest.expiryMode; delete rest.expiryPreset; delete rest.expiryFrom; delete rest.expiryTo
                    if (mode === 'relative') setFilter({ ...rest, expiryMode: 'relative', expiryPreset: 'next30d' })
                    else if (mode === 'fixed') setFilter({ ...rest, expiryMode: 'fixed', expiryFrom: new Date().toISOString().slice(0, 10) })
                    else setFilter(rest)
                  }}>
                  <option value="">{t('不限')}</option>
                  <option value="relative">{t('动态相对时间')}</option>
                  <option value="fixed">{t('固定起止日期')}</option>
                </select>
              </label>
              {af.expiryMode === 'relative' && (
                <label>
                  {t('到期范围')}
                  <select className="input" value={af.expiryPreset ?? 'next30d'}
                    onChange={(e) => setFilter({ ...af, expiryMode: 'relative', expiryPreset: e.target.value as AssetViewFilter['expiryPreset'] })}>
                    {ASSET_EXPIRY_PRESETS.map((p) => <option key={p} value={p}>{datePresetLabel(p)}</option>)}
                  </select>
                </label>
              )}
            </div>
            {af.expiryMode === 'fixed' && (
              <div className="sv-row">
                <label>{t('起始日期')}<input className="input" type="date" value={af.expiryFrom ?? ''} onChange={(e) => setFilter({ ...af, expiryFrom: e.target.value || undefined })} /></label>
                <label>{t('结束日期')}<input className="input" type="date" value={af.expiryTo ?? ''} onChange={(e) => setFilter({ ...af, expiryTo: e.target.value || undefined })} /></label>
              </div>
            )}
            <label>
              {t('关键词')}
              <input className="input" maxLength={200} value={af.q ?? ''}
                onChange={(e) => setFilter({ ...af, q: e.target.value || undefined })} />
            </label>
          </>
        )}

        {/* 监控筛选 */}
        {resourceKind === 'monitor' && (
          <>
            <div>
              <span style={{ fontSize: 13, color: 'var(--ink-2)', display: 'block', marginBottom: 4 }}>{t('当前状态')}</span>
              <div className="sv-toggle-group">
                {MONITOR_VIEW_STATES.map((st) => (
                  <button key={st} type="button" className={'sv-toggle' + (mf.states?.includes(st) ? ' is-on' : '')}
                    onClick={() => setFilter({ ...mf, states: toggleIn(mf.states, st) })}>
                    {monitorStateLabel(st)}
                  </button>
                ))}
              </div>
            </div>
            <div className="sv-row">
              <label>
                {t('分类分组（逗号分隔）')}
                <input className="input" value={(mf.groups ?? []).join(', ')}
                  onChange={(e) => {
                    const list = e.target.value.split(/[,，]+/).map((s) => s.trim()).filter(Boolean)
                    setFilter({ ...mf, groups: list.length ? list : undefined })
                  }} />
              </label>
              <label>
                {t('探针类型')}
                <select className="input" value={mf.type ?? ''}
                  onChange={(e) => setFilter({ ...mf, type: (e.target.value || undefined) as MonitorViewFilter['type'] })}>
                  <option value="">{t('不限')}</option>
                  {MONITOR_VIEW_TYPES.map((tp) => <option key={tp} value={tp}>{tp}</option>)}
                </select>
              </label>
            </div>
            <label>
              {t('关键词')}
              <input className="input" maxLength={200} value={mf.q ?? ''}
                onChange={(e) => setFilter({ ...mf, q: e.target.value || undefined })} />
            </label>
          </>
        )}

        {/* 实时预览 */}
        <div className="sv-preview" role="region" aria-label={t('视图预览')}>
          <div className="sv-preview-head">
            <strong>{t('实时预览')}</strong>
            <span>
              {previewLoading ? t('计算中…') : preview ? t('共 {n} 条', { n: preview.total }) : ''}
            </span>
          </div>
          {preview?.resolvedWindow && (
            <div style={{ color: 'var(--muted)', marginBottom: 4 }}>{formatWindowSummary(preview.resolvedWindow)}</div>
          )}
          {preview?.issues?.map((issue) => (
            <div key={`${issue.code}-${issue.refId}`} className={`sv-banner ${issue.severity === 'error' ? 'is-error' : 'is-warn'}`}>
              <AlertTriangle size={14} /> {issueLabel(issue)}
            </div>
          ))}
          {previewError ? (
            <div style={{ color: 'var(--danger)' }}>{previewError}</div>
          ) : preview && preview.items.length === 0 ? (
            <div style={{ color: 'var(--muted)' }}>{preview.stale ? t('筛选条件失效，请修复上方提示') : t('暂无匹配记录')}</div>
          ) : (
            preview?.items.map((item) => {
              const info = viewItemLabel(resourceKind, item)
              return <div key={String(item.id)} className="sv-preview-item">{info.title} <small style={{ color: 'var(--muted)' }}>{info.meta}</small></div>
            })
          )}
        </div>

        <div className="sv-modal-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>{t('取消')}</button>
          {editing ? (
            <>
              <button type="button" className="btn" disabled={saving} onClick={() => save(true)}>
                {t('另存为新视图')}
              </button>
              <button type="button" className="btn btn-primary" disabled={saving} onClick={() => save(false)}>
                {saving ? t('保存中…') : t('覆盖保存原视图')}
              </button>
            </>
          ) : (
            <button type="button" className="btn btn-primary" disabled={saving} onClick={() => save(false)}>
              {saving ? t('保存中…') : t('保存视图')}
            </button>
          )}
        </div>
      </div>
    </Modal>
  )
}
