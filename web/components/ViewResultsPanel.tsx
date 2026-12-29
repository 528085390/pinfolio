import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { AlertTriangle, RefreshCw } from 'lucide-react'
import type { SavedViewDto, ViewResultResponse } from '../../shared/views'
import { t } from '../lib/i18n'
import { formatWindowSummary, issueLabel, restoreScrollPos, saveScrollPos, viewItemLabel, viewsApi } from '../lib/views'
import { Spinner } from './ui'

// 切换视图清除上一次新增/保存回执，普通更新只刷新结果。
export function useSavedView() {
  const [{ savedView, revision, createdId, checkReason }, setState] = useState<{
    savedView: SavedViewDto | null; revision: number; createdId?: number; checkReason?: 'created' | 'saved'
  }>({ savedView: null, revision: 0 })
  const setSavedView = useCallback((view: SavedViewDto | null) => {
    setState(prev => ({ savedView: view, revision: prev.revision + 1 }))
  }, [])
  // 首屏已按服务端的最新版本执行。同步条件时保留新增回执，不再触发第二次请求。
  const syncView = useCallback((view: SavedViewDto) => {
    setState(prev => prev.savedView?.id === view.id && view.version > prev.savedView.version
      ? { ...prev, savedView: view }
      : prev)
  }, [])
  const refreshView = useCallback((id?: number, reason: 'created' | 'saved' = 'created') => {
    setState(prev => ({
      savedView: prev.savedView,
      revision: prev.savedView ? prev.revision + 1 : prev.revision,
      createdId: prev.savedView ? id : undefined,
      checkReason: prev.savedView && id ? reason : undefined,
    }))
  }, [])
  return { savedView, setSavedView, syncView, revision, createdId, checkReason, refreshView }
}

export function ViewResultsPanel({
  view,
  revision,
  createdId,
  onViewUpdated,
  checkReason = 'created',
  onCheckResult,
  onEdit,
  onOpenItem,
}: {
  view: SavedViewDto
  revision: number
  createdId?: number
  onViewUpdated: (view: SavedViewDto) => void
  checkReason?: 'created' | 'saved'
  onCheckResult?: (id: number, matches: boolean, reason: 'created' | 'saved') => void
  onEdit: () => void
  onOpenItem: (item: Record<string, unknown>) => void
}) {
  const [meta, setMeta] = useState<(ViewResultResponse & { checkId?: number }) | null>(null)
  const items = meta?.items ?? []
  const [changed, setChanged] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState('')
  const seqRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const checkResultRef = useRef(onCheckResult)
  checkResultRef.current = onCheckResult
  const scrollKey = `${view.resourceKind}:${view.id}`

  const load = useCallback(async (previous?: ViewResultResponse | null, checkId?: number) => {
    const cursor = previous?.nextCursor
    if (cursor && abortRef.current) return
    abortRef.current?.abort()
    const ctrl = new AbortController()
    abortRef.current = ctrl
    const seq = ++seqRef.current
    if (cursor) setLoadingMore(true)
    else {
      setLoading(true)
      setLoadingMore(false)
      setMeta(null)
      setChanged(false)
      setError('')
    }
    try {
      const res = await viewsApi.results(view.id, { limit: 20, cursor, checkId, signal: ctrl.signal })
      if (ctrl.signal.aborted || seq !== seqRef.current) return
      const merged = previous ? previous.items.concat(res.items) : res.items
      if (previous && (res.view.id !== previous.view.id || res.view.version !== previous.view.version ||
          !res.items.length || res.nextCursor === cursor ||
          res.asOf !== previous.asOf || res.total !== previous.total ||
          new Set(merged.map(item => item.id)).size !== merged.length ||
          (res.hasMore ? merged.length >= res.total || !res.nextCursor : merged.length !== res.total))) {
        setChanged(true)
        setMeta(null)
        return
      }
      if (!cursor) onViewUpdated(res.view)
      setMeta({ ...res, items: merged, checkId })
      setError('')
      if (!cursor && checkId && res.matches !== undefined) {
        checkResultRef.current?.(checkId, res.matches, checkReason)
      }
      if (!cursor) restoreScrollPos(scrollKey)
    } catch (err) {
      if (ctrl.signal.aborted || seq !== seqRef.current) return
      setMeta(null)
      if ((err as { status?: number }).status === 409) setChanged(true)
      else setError((err as Error)?.message || t('加载失败'))
    } finally {
      if (seq === seqRef.current) {
        abortRef.current = null
        setLoading(false)
        setLoadingMore(false)
      }
    }
  }, [view.id, scrollKey, onViewUpdated, checkReason])

  useLayoutEffect(() => {
    void load(null, createdId)
    return () => {
      seqRef.current++
      saveScrollPos(scrollKey)
      abortRef.current?.abort()
    }
  }, [load, revision, scrollKey, createdId])

  return (
    <section className="sv-results" aria-label={view.name}>
      <div className="sv-results-head">
        <div>
          <strong>{view.name}</strong>
          {meta && (
            <span style={{ marginLeft: 8 }}>
              {meta.totalExact ? t('共 {n} 条', { n: meta.total }) : t('至少 {n} 条', { n: meta.total })}
            </span>
          )}
          {meta?.resolvedWindow && (
            <span style={{ marginLeft: 8, color: 'var(--muted)' }}>
              {formatWindowSummary(meta.resolvedWindow)}
            </span>
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {meta?.asOf && (
            <span style={{ fontSize: 11, color: 'var(--muted)' }}>
              {t('刷新于 {time}', { time: new Date(meta.asOf).toLocaleTimeString() })}
            </span>
          )}
          <button type="button" className="btn btn-sm" onClick={() => load(null)} disabled={loading}>
            <RefreshCw size={13} /> {t('刷新')}
          </button>
        </div>
      </div>

      {!loading && !error && createdId && meta?.checkId === createdId && meta.matches !== undefined && (
        <div className={meta.matches ? 'sv-banner' : 'sv-banner is-warn'} role="status">
          {checkReason === 'saved'
            ? (meta.matches ? t('已保存，符合当前视图筛选条件') : t('已保存但不在当前视图'))
            : (meta.matches ? t('已创建，符合当前视图筛选条件') : t('已创建但不在当前视图'))}
          <button type="button" className="btn btn-sm" onClick={() => onOpenItem({ id: createdId })}>
            {t('查看记录')} #{createdId}
          </button>
        </div>
      )}

      {meta?.issues?.map((issue) => (
        <div key={`${issue.code}-${issue.refId}`} className={`sv-banner ${issue.severity === 'error' ? 'is-error' : 'is-warn'}`}>
          <AlertTriangle size={15} />
          <span style={{ flex: 1 }}>
            {issue.severity === 'error' ? `${t('筛选条件失效')}：${issueLabel(issue)}` : issueLabel(issue)}
          </span>
          <button type="button" className="btn btn-sm" onClick={onEdit}>{t('编辑条件')}</button>
        </div>
      ))}

      {/* 各状态用独立 key，避免 loading 结束时 React 复用 .empty 节点导致 padding/margin 瞬态过渡偏移滚动位置 */}
      {loading ? (
        <div key="loading" className="empty"><Spinner /></div>
      ) : changed ? (
        <div key="changed" className="sv-banner is-warn" role="alert">
          <AlertTriangle size={15} />
          <span style={{ flex: 1 }}>{t('列表、筛选条件或日期范围已变化，请刷新后从头查看。')}</span>
          <button type="button" className="btn btn-sm" onClick={() => load(null, createdId)}>{t('刷新列表')}</button>
        </div>
      ) : error ? (
        <div key="error" className="sv-banner is-error" role="alert">
          <AlertTriangle size={15} />
          <span style={{ flex: 1 }}>{t('查询失败：{msg}', { msg: error })}</span>
          <button type="button" className="btn btn-sm" onClick={() => load(null, createdId)}>{t('重试')}</button>
        </div>
      ) : meta?.stale ? (
        <div key="stale" style={{ padding: '16px 0', color: 'var(--danger)', fontSize: 13 }}>
          {t('当前视图引用的条件已失效，未退化为全量记录。请点击「编辑条件」修复或移除失效引用。')}
        </div>
      ) : items.length === 0 ? (
        <div key="empty" style={{ padding: '16px 0', color: 'var(--muted)', fontSize: 13 }}>
          {t('当前筛选条件下暂无匹配记录')}
        </div>
      ) : (
        <div key="list" className="sv-result-list">
          {items.map((item) => {
            const info = viewItemLabel(view.resourceKind, item)
            return (
              <button
                key={String(item.id)}
                type="button"
                className="sv-result-row"
                onClick={() => {
                  saveScrollPos(scrollKey)
                  onOpenItem(item)
                }}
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

      {!loading && meta?.hasMore && meta.nextCursor && (
        <div style={{ display: 'flex', justifyContent: 'center', marginTop: 12 }}>
          <button type="button" className="btn btn-ghost btn-sm" disabled={loadingMore} onClick={() => load(meta, meta.checkId)}>
            {loadingMore ? t('加载中…') : t('加载更多（已显示 {shown} / 共 {total}）', { shown: items.length, total: meta.total })}
          </button>
        </div>
      )}
    </section>
  )
}
