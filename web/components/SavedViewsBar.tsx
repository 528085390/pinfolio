import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  BookmarkPlus,
  Copy,
  Edit2,
  Home,
  Pin,
  Star,
  Trash2,
} from 'lucide-react'
import type { SavedViewDto, ViewFilter, ViewResourceKind } from '../../shared/views'
import type { Tag } from '../lib/api'
import { t } from '../lib/i18n'
import { sortLabel, VIEW_ICON_COMPONENTS, viewsApi } from '../lib/views'
import { ViewEditorModal } from './ViewEditorModal'
import '../styles/views.css'

export function SavedViewsBar({
  resourceKind,
  activeView,
  onSelectView,
  getCurrentFilter,
  getCurrentSort,
  tags = [],
  onChanged,
  externalEditView,
  onClearExternalEdit,
}: {
  resourceKind: ViewResourceKind
  activeView: SavedViewDto | null
  onSelectView: (view: SavedViewDto | null) => void
  getCurrentFilter: () => ViewFilter
  getCurrentSort?: () => string
  tags?: Tag[]
  onChanged?: () => void
  externalEditView?: SavedViewDto | null
  onClearExternalEdit?: () => void
}) {
  const [views, setViews] = useState<SavedViewDto[]>([])
  const [editorOpen, setEditorOpen] = useState(false)
  const [editing, setEditing] = useState<SavedViewDto | null>(null)
  const [initial, setInitial] = useState<{ filter: ViewFilter; sort?: string }>()
  const [error, setError] = useState('')
  const [moving, setMoving] = useState(false)
  const [notice, setNotice] = useState('')
  const [layoutViewIds, setLayoutViewIds] = useState<Set<number>>(new Set())
  const activeViewId = activeView?.id ?? null
  const selectedId = useRef(activeViewId)
  selectedId.current = activeViewId
  const loadSeqRef = useRef(0)
  const loadAbortRef = useRef<AbortController | null>(null)

  const load = useCallback(async () => {
    loadAbortRef.current?.abort()
    const ctrl = new AbortController()
    loadAbortRef.current = ctrl
    const seq = ++loadSeqRef.current
    try {
      const [res, layout] = await Promise.all([
        viewsApi.list(resourceKind, ctrl.signal),
        viewsApi.getLayout(ctrl.signal).catch(() => null),
      ])
      if (ctrl.signal.aborted || seq !== loadSeqRef.current) return
      setViews(res.items)
      if (layout) setLayoutViewIds(new Set(layout.widgets.map((w) => w.viewId)))
      setError('')
      return res.items
    } catch (err) {
      if (ctrl.signal.aborted || seq !== loadSeqRef.current) return
      setError((err as Error)?.message || t('视图加载失败'))
    }
  }, [resourceKind])

  useEffect(() => {
    void load()
    return () => {
      loadAbortRef.current?.abort()
      loadSeqRef.current += 1
    }
  }, [load])

  useEffect(() => {
    if (externalEditView) {
      setEditing(externalEditView)
      setInitial(undefined)
      setEditorOpen(true)
      onClearExternalEdit?.()
    }
  }, [externalEditView, onClearExternalEdit])

  // 另一客户端可能已修改视图，刷新结果后同步标签、排序及编辑器的版本。
  useEffect(() => {
    if (activeView && views.some(v => v.id === activeView.id && v.version < activeView.version)) {
      setViews(views.map(v => v.id === activeView.id ? activeView : v))
    }
  }, [activeView, views])

  async function mutateView(v: SavedViewDto, patch: Parameters<typeof viewsApi.update>[1]) {
    try {
      const updated = await viewsApi.update(v.id, patch)
      await load()
      if (activeViewId === v.id) onSelectView(updated)
      onChanged?.()
    } catch (err) {
      setError((err as Error)?.message || t('操作失败'))
    }
  }

  async function duplicate(v: SavedViewDto) {
    try {
      const copy = await viewsApi.duplicate(v.id)
      await load()
      onSelectView(copy)
      onChanged?.()
    } catch (err) {
      setError((err as Error)?.message || t('复制失败'))
    }
  }

  async function remove(v: SavedViewDto) {
    if (!window.confirm(t('确定删除视图「{name}」？源记录不会被删除，首页引用将自动解除。', { name: v.name }))) return
    try {
      await viewsApi.remove(v.id, v.version)
      await load()
      if (activeViewId === v.id) onSelectView(null)
      onChanged?.()
    } catch (err) {
      setError((err as Error)?.message || t('删除失败'))
    }
  }

  async function toggleHome(v: SavedViewDto) {
    try {
      const layout = await viewsApi.getLayout()
      const exists = layout.widgets.some((w) => w.viewId === v.id)
      const next = exists
        ? layout.widgets.filter((w) => w.viewId !== v.id).map((w, i) => ({
            viewId: w.viewId, layoutOrder: i, presentation: w.presentation, limit: w.limit,
          }))
        : [
            ...layout.widgets.map((w, i) => ({
              viewId: w.viewId, layoutOrder: i, presentation: w.presentation, limit: w.limit,
            })),
            { viewId: v.id, layoutOrder: layout.widgets.length, presentation: 'list' as const, limit: 5 },
          ]
      await viewsApi.putLayout({ version: layout.version, widgets: next })
      setLayoutViewIds(new Set(next.map((w) => w.viewId)))
      setNotice(exists ? t('已从首页移除') : t('已添加到首页「我的视图」'))
      setTimeout(() => setNotice(''), 2500)
    } catch (err) {
      setError((err as Error)?.message || t('更新首页布局失败'))
    }
  }

  const index = views.findIndex(item => item.id === activeViewId)
  function neighbor(dir: -1 | 1) {
    const target = views[index + dir]
    return activeView && target?.pinned === activeView.pinned && target.favorite === activeView.favorite
      ? target : undefined
  }

  async function reloadSelection(id: number) {
    const items = await load()
    if (items && selectedId.current === id) onSelectView(items.find(item => item.id === id) ?? null)
  }

  async function moveOrder(view: SavedViewDto, dir: -1 | 1) {
    const target = neighbor(dir)
    if (moving || !target) return
    setMoving(true)
    try {
      await viewsApi.move(view, target, dir < 0 ? 'before' : 'after')
      await reloadSelection(view.id)
    } catch (err) {
      if ((err as { status?: number }).status === 409) {
        await reloadSelection(view.id)
        setError(t('视图顺序或内容已变更，请核对最新列表后重试。'))
      } else {
        setError((err as Error)?.message || t('操作失败'))
      }
    } finally {
      setMoving(false)
    }
  }

  return (
    <>
      <div className="sv-bar" role="region" aria-label={t('我的视图')}>
        <div className="sv-bar-chips">
          <button
            type="button"
            className={'sv-chip' + (activeViewId === null ? ' is-active' : '')}
            onClick={() => onSelectView(null)}
          >
            {t('默认列表')}
          </button>
          {views.map((v) => {
            const Icon = v.icon ? VIEW_ICON_COMPONENTS[v.icon] : null
            return (
              <button
                key={v.id}
                type="button"
                className={'sv-chip' + (activeViewId === v.id ? ' is-active' : '') + (v.stale ? ' is-stale' : '')}
                onClick={() => onSelectView(v)}
                title={v.name}
              >
                {v.pinned && <Pin size={12} />}
                {v.favorite && <Star size={12} />}
                {Icon && <Icon size={13} />}
                {v.stale && <AlertTriangle size={12} />}
                <span>{v.name}</span>
              </button>
            )
          })}
        </div>

        <div className="sv-chip-actions">
          <button
            type="button"
            className="btn btn-sm"
            disabled={activeViewId !== null && !activeView}
            onClick={() => {
              setEditing(null)
              setInitial(activeView
                ? { filter: activeView.filter, sort: activeView.sort }
                : { filter: getCurrentFilter(), sort: getCurrentSort?.() })
              setEditorOpen(true)
            }}
          >
            <BookmarkPlus size={14} /> {t('保存当前视图')}
          </button>
        </div>

        {activeView && (
          <div className="sv-active-meta">
            <span>{sortLabel(activeView.sort)}</span>
            {activeView.stale && <span style={{ color: 'var(--danger)' }}>{t('筛选条件失效')}</span>}
            <div style={{ marginLeft: 'auto', display: 'flex', flexWrap: 'wrap', gap: 4 }}>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setEditing(activeView); setEditorOpen(true) }} title={t('编辑')}>
                <Edit2 size={13} /> {t('编辑')}
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => duplicate(activeView)} title={t('复制')}>
                <Copy size={13} />
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => mutateView(activeView, { version: activeView.version, favorite: !activeView.favorite })} title={activeView.favorite ? t('取消收藏') : t('收藏')}>
                <Star size={13} fill={activeView.favorite ? 'currentColor' : 'none'} />
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => mutateView(activeView, { version: activeView.version, pinned: !activeView.pinned })} title={activeView.pinned ? t('取消置顶') : t('置顶')}>
                <Pin size={13} />
              </button>
              <button type="button" className="btn btn-ghost btn-sm" disabled={moving || !neighbor(-1)} onClick={() => moveOrder(activeView, -1)} title={t('前移')}>
                <ArrowLeft size={13} />
              </button>
              <button type="button" className="btn btn-ghost btn-sm" disabled={moving || !neighbor(1)} onClick={() => moveOrder(activeView, 1)} title={t('后移')}>
                <ArrowRight size={13} />
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => toggleHome(activeView)} title={layoutViewIds.has(activeView.id) ? t('从首页移除') : t('添加到首页')}>
                <Home size={13} /> {layoutViewIds.has(activeView.id) ? t('已在首页') : t('加到首页')}
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => remove(activeView)} title={t('删除')}>
                <Trash2 size={13} />
              </button>
            </div>
          </div>
        )}

        {notice && <div style={{ width: '100%', fontSize: 12, color: 'var(--ok)' }} role="status">{notice}</div>}
        {error && <div style={{ width: '100%', fontSize: 12, color: 'var(--danger)' }} role="alert">{error}</div>}
      </div>

      <ViewEditorModal
        open={editorOpen}
        resourceKind={resourceKind}
        editing={editing}
        initialFilter={initial?.filter}
        initialSort={initial?.sort}
        tags={tags}
        onClose={() => setEditorOpen(false)}
        onSaved={(saved) => {
          void load()
          onSelectView(saved)
          onChanged?.()
        }}
      />
    </>
  )
}
