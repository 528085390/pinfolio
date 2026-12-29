import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  LayoutGrid,
  Plus,
  RefreshCw,
  Settings2,
  Trash2,
} from 'lucide-react'
import {
  MAX_DASHBOARD_WIDGETS,
  MAX_WIDGET_LIMIT,
  type DashboardLayoutDto,
  type DashboardWidgetDto,
  type SavedViewDto,
  type ViewResultResponse,
  type WidgetPresentation,
} from '../../shared/views'
import { t } from '../lib/i18n'
import { issueLabel, resourceKindLabel, VIEW_ICON_COMPONENTS, viewItemLabel, viewsApi } from '../lib/views'
import { Modal } from './ui'
import '../styles/views.css'

type DraftWidget = {
  viewId: number
  name: string
  resourceKind: SavedViewDto['resourceKind']
  presentation: WidgetPresentation
  limit: number
}

function WidgetCard({
  widget,
  revision,
  onOpenView,
  onOpenItem,
}: {
  widget: DashboardWidgetDto
  revision: number
  onOpenView: (view: SavedViewDto) => void
  onOpenItem: (view: SavedViewDto, item: Record<string, unknown>) => void
}) {
  const [data, setData] = useState<ViewResultResponse | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const seqRef = useRef(0)

  const load = useCallback((signal?: AbortSignal) => {
    const seq = ++seqRef.current
    setData(null)
    setLoading(true)
    setError('')
    viewsApi.results(widget.viewId, { limit: widget.limit, signal })
      .then((res) => {
        if (signal?.aborted || seq !== seqRef.current) return
        setData(res)
        setError('')
      })
      .catch((err) => {
        if (signal?.aborted || seq !== seqRef.current) return
        setError((err as Error)?.message || t('加载失败'))
      })
      .finally(() => {
        if (seq === seqRef.current) setLoading(false)
      })
  }, [widget.viewId, widget.limit])

  useEffect(() => {
    const ctrl = new AbortController()
    load(ctrl.signal)
    return () => ctrl.abort()
  }, [load, revision, widget.view.version])

  const view = data?.view ?? widget.view
  const Icon = view.icon ? VIEW_ICON_COMPONENTS[view.icon] : null
  const remaining = data ? Math.max(0, data.total - data.items.length) : 0

  return (
    <section
      className={'card my-view-card' + (widget.presentation === 'compact' ? ' is-compact' : '')}
      aria-label={view.name}
    >
      <div className="my-view-card-head">
        <button type="button" className="my-view-title" onClick={() => onOpenView(view)}>
          {Icon && <Icon size={15} />}
          <span>{view.name}</span>
          <ArrowUpRight size={14} />
        </button>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span className="sv-badge">{resourceKindLabel(view.resourceKind)}</span>
          {data && (
            <span className="today-count">
              {data.totalExact ? data.total : `≥${data.total}`}
            </span>
          )}
        </div>
      </div>

      {data?.issues?.map((issue) => (
        <div key={`${issue.code}-${issue.refId}`} className={`sv-banner ${issue.severity === 'error' ? 'is-error' : 'is-warn'}`} style={{ marginBottom: 8 }}>
          <AlertTriangle size={14} />
          <span>{issue.severity === 'error' ? `${t('筛选条件失效')}：${issueLabel(issue)}` : issueLabel(issue)}</span>
        </div>
      ))}

      {loading && !data ? (
        <div style={{ fontSize: 13, color: 'var(--muted)', padding: '8px 0' }} role="status">{t('加载中…')}</div>
      ) : error ? (
        <div className="sv-banner is-error" role="alert">
          <span style={{ flex: 1 }}>{t('查询失败：{msg}', { msg: error })}</span>
          <button type="button" className="btn btn-sm" onClick={() => load()}>{t('重试')}</button>
        </div>
      ) : data?.stale ? (
        <div style={{ fontSize: 13, color: 'var(--danger)', padding: '6px 0' }}>
          <button type="button" className="btn btn-sm" onClick={() => onOpenView(view)}>
            {t('打开视图并修复失效条件')}
          </button>
        </div>
      ) : !data || data.items.length === 0 ? (
        <div style={{ fontSize: 13, color: 'var(--muted)', padding: '8px 0' }}>{t('暂无匹配记录')}</div>
      ) : (
        <div className="sv-result-list">
          {data.items.map((item) => {
            const info = viewItemLabel(view.resourceKind, item)
            return (
              <button
                key={String(item.id)}
                type="button"
                className="sv-result-row"
                onClick={() => onOpenItem(view, item)}
              >
                <div className="sv-result-main">
                  <span className="sv-result-title">{info.title}</span>
                  <span className="sv-result-meta">{info.meta}</span>
                </div>
                {info.badge && <span className="sv-badge" data-tone={info.badgeTone}>{info.badge}</span>}
              </button>
            )
          })}
        </div>
      )}

      <div className="my-view-foot">
        <span>
          {data?.asOf ? t('刷新于 {time}', { time: new Date(data.asOf).toLocaleTimeString() }) : ''}
        </span>
        {remaining > 0 ? (
          <button type="button" className="btn btn-ghost btn-sm" style={{ color: 'var(--accent-strong)' }} onClick={() => onOpenView(view)}>
            {t('还有 {n} 条 · 查看更多', { n: remaining })}
          </button>
        ) : data && !data.stale ? (
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => onOpenView(view)}>
            {t('打开完整列表')}
          </button>
        ) : null}
      </div>
    </section>
  )
}

export function MyViewsSection({
  revision,
  onOpenView,
  onOpenItem,
}: {
  revision: number
  onOpenView: (view: SavedViewDto) => void
  onOpenItem: (view: SavedViewDto, item: Record<string, unknown>) => void
}) {
  const [layout, setLayout] = useState<DashboardLayoutDto | null>(null)
  const [layoutError, setLayoutError] = useState('')
  const [widgetTick, setWidgetTick] = useState(0)
  const [editorOpen, setEditorOpen] = useState(false)
  const [allViews, setAllViews] = useState<SavedViewDto[]>([])
  const [draft, setDraft] = useState<DraftWidget[]>([])
  const [draftVersion, setDraftVersion] = useState(1)
  const [addId, setAddId] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [conflict, setConflict] = useState(false)

  const layoutSeq = useRef(0)
  const loadLayout = useCallback(async (signal?: AbortSignal) => {
    const seq = ++layoutSeq.current
    try {
      const res = await viewsApi.getLayout(signal)
      if (signal?.aborted || seq !== layoutSeq.current) return
      setLayout(res)
      setLayoutError('')
    } catch (err) {
      if (signal?.aborted || seq !== layoutSeq.current) return
      setLayoutError((err as Error)?.message || t('无法加载首页视图布局'))
    }
  }, [])

  useEffect(() => {
    const ctrl = new AbortController()
    void loadLayout(ctrl.signal)
    return () => ctrl.abort()
  }, [loadLayout, revision])

  // 统一刷新：切回前台页签时刷新一次，页面不可见时暂停，绝不每秒轮询
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void loadLayout()
        setWidgetTick((n) => n + 1)
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [loadLayout])

  async function openEditor() {
    setSaveError('')
    setConflict(false)
    try {
      const [latestLayout, viewsRes] = await Promise.all([viewsApi.getLayout(), viewsApi.list()])
      setLayout(latestLayout)
      setAllViews(viewsRes.items)
      setDraftVersion(latestLayout.version)
      setDraft(latestLayout.widgets.map((w) => ({
        viewId: w.viewId,
        name: w.view.name,
        resourceKind: w.view.resourceKind,
        presentation: w.presentation,
        limit: w.limit,
      })))
      setAddId('')
      setEditorOpen(true)
    } catch (err) {
      setLayoutError((err as Error)?.message || t('加载视图列表失败'))
    }
  }

  function addDraftWidget() {
    const vid = Number(addId)
    if (!vid || draft.some((d) => d.viewId === vid) || draft.length >= MAX_DASHBOARD_WIDGETS) return
    const v = allViews.find((item) => item.id === vid)
    if (!v) return
    setDraft((prev) => [...prev, { viewId: v.id, name: v.name, resourceKind: v.resourceKind, presentation: 'list', limit: 5 }])
    setAddId('')
  }

  function moveDraft(index: number, dir: -1 | 1) {
    const nextIdx = index + dir
    if (nextIdx < 0 || nextIdx >= draft.length) return
    setDraft((prev) => {
      const copy = [...prev]
      const [moved] = copy.splice(index, 1)
      copy.splice(nextIdx, 0, moved)
      return copy
    })
  }

  async function saveLayout() {
    setSaving(true)
    setSaveError('')
    setConflict(false)
    try {
      const saved = await viewsApi.putLayout({
        version: draftVersion,
        widgets: draft.map((d, i) => ({
          viewId: d.viewId,
          layoutOrder: i,
          presentation: d.presentation,
          limit: Math.min(MAX_WIDGET_LIMIT, Math.max(1, d.limit)),
        })),
      })
      layoutSeq.current++
      setLayout(saved)
      setEditorOpen(false)
      setWidgetTick((n) => n + 1)
    } catch (err) {
      const status = (err as { status?: number })?.status
      if (status === 409) {
        setConflict(true)
        setSaveError(t('首页布局已被其他操作更新，请刷新后再保存。'))
      } else {
        setSaveError((err as Error)?.message || t('保存布局失败'))
      }
    } finally {
      setSaving(false)
    }
  }

  const availableToAdd = allViews.filter((v) => !draft.some((d) => d.viewId === v.id))

  return (
    <section className="my-views-section" aria-label={t('我的视图')}>
      <div className="my-views-head">
        <h2><LayoutGrid size={17} /> {t('我的视图')}</h2>
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" className="btn btn-sm" onClick={() => { void loadLayout(); setWidgetTick((n) => n + 1) }}>
            <RefreshCw size={13} /> {t('统一刷新')}
          </button>
          <button type="button" className="btn btn-sm" onClick={() => void openEditor()}>
            <Settings2 size={13} /> {t('配置首页视图')}
          </button>
        </div>
      </div>

      {layoutError && (
        <div className="sv-banner is-error" role="alert">
          <AlertTriangle size={15} />
          <span style={{ flex: 1 }}>{layoutError}</span>
          <button type="button" className="btn btn-sm" onClick={() => void loadLayout()}>{t('重试')}</button>
        </div>
      )}

      {!layout ? null : layout.widgets.length === 0 ? (
        <div className="card" style={{ padding: 16, fontSize: 13, color: 'var(--muted)', display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
          <span>{t('尚未在首页添加自定义视图卡片。可以在任务、便签、收件箱、资产或监控页面保存常用筛选，再固定到这里。')}</span>
          <button type="button" className="btn btn-sm" onClick={() => void openEditor()}>
            <Plus size={14} /> {t('添加视图卡片')}
          </button>
        </div>
      ) : (
        <div className="my-views-grid">
          {layout.widgets.map((w) => (
            <WidgetCard
              key={w.id}
              widget={w}
              revision={revision + widgetTick}
              onOpenView={onOpenView}
              onOpenItem={onOpenItem}
            />
          ))}
        </div>
      )}

      <Modal open={editorOpen} onClose={() => setEditorOpen(false)} title={t('配置首页「我的视图」')}>
        <div className="sv-form">
          {saveError && (
            <div className="sv-banner is-error" role="alert">
              <AlertTriangle size={14} />
              <span style={{ flex: 1 }}>{saveError}</span>
              {conflict && (
                <button type="button" className="btn btn-sm" onClick={() => void openEditor()}>
                  {t('刷新最新布局')}
                </button>
              )}
            </div>
          )}

          <div style={{ fontSize: 12, color: 'var(--muted)' }}>
            {t('最多可添加 {max} 个视图卡片；删除卡片或视图不会删除任何源记录。', { max: MAX_DASHBOARD_WIDGETS })}
          </div>

          <div style={{ display: 'flex', gap: 8 }}>
            <select className="input" value={addId} onChange={(e) => setAddId(e.target.value)} aria-label={t('选择要添加的视图')}>
              <option value="">{availableToAdd.length ? t('选择视图…') : t('暂无更多可添加的视图')}</option>
              {availableToAdd.map((v) => (
                <option key={v.id} value={v.id}>{v.name} · {resourceKindLabel(v.resourceKind)}</option>
              ))}
            </select>
            <button type="button" className="btn" disabled={!addId || draft.length >= MAX_DASHBOARD_WIDGETS} onClick={addDraftWidget}>
              <Plus size={14} /> {t('添加')}
            </button>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {draft.map((w, idx) => (
              <div key={w.viewId} className="layout-editor-row">
                <strong>{w.name} <small style={{ color: 'var(--muted)', fontWeight: 400 }}>({resourceKindLabel(w.resourceKind)})</small></strong>
                <select
                  className="input"
                  style={{ width: 'auto', minHeight: 32 }}
                  value={w.presentation}
                  aria-label={t('卡片样式')}
                  onChange={(e) => setDraft((prev) => prev.map((it, i) => i === idx ? { ...it, presentation: e.target.value as WidgetPresentation } : it))}
                >
                  <option value="list">{t('列表卡片')}</option>
                  <option value="compact">{t('紧凑卡片')}</option>
                </select>
                <label style={{ flexDirection: 'row', alignItems: 'center', gap: 4, fontSize: 12 }}>
                  {t('前 N 条')}
                  <input
                    className="input"
                    type="number"
                    min={1}
                    max={MAX_WIDGET_LIMIT}
                    style={{ width: 64, minHeight: 32 }}
                    value={w.limit}
                    onChange={(e) => setDraft((prev) => prev.map((it, i) => i === idx ? { ...it, limit: Number(e.target.value) || 5 } : it))}
                  />
                </label>
                <div style={{ display: 'flex', gap: 4 }}>
                  <button type="button" className="btn btn-ghost btn-sm" disabled={idx === 0} onClick={() => moveDraft(idx, -1)} aria-label={t('上移')}>
                    <ArrowUp size={13} />
                  </button>
                  <button type="button" className="btn btn-ghost btn-sm" disabled={idx === draft.length - 1} onClick={() => moveDraft(idx, 1)} aria-label={t('下移')}>
                    <ArrowDown size={13} />
                  </button>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => setDraft((prev) => prev.filter((_, i) => i !== idx))} aria-label={t('移除')}>
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            ))}
          </div>

          <div className="sv-modal-actions">
            <button type="button" className="btn btn-ghost" onClick={() => setEditorOpen(false)}>{t('取消')}</button>
            <button type="button" className="btn btn-primary" disabled={saving} onClick={() => void saveLayout()}>
              {saving ? t('保存中…') : t('保存首页布局')}
            </button>
          </div>
        </div>
      </Modal>
    </section>
  )
}
