import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, RefreshCw } from 'lucide-react'
import type { SavedViewDto, ViewResultResponse } from '../../shared/views'
import { t } from '../lib/i18n'
import { formatWindowSummary, issueLabel, restoreScrollPos, saveScrollPos, viewItemLabel, viewsApi } from '../lib/views'
import { Spinner } from './ui'

// 切换视图清除上一次新增回执，普通更新只刷新结果。
export function useSavedView() {
  const [{ savedView, revision, createdId }, setState] = useState<{
    savedView: SavedViewDto | null; revision: number; createdId?: number
  }>({ savedView: null, revision: 0 })
  const setSavedView = useCallback((view: SavedViewDto | null) => {
    setState(prev => ({ savedView: view, revision: prev.revision }))
  }, [])
  const refreshView = useCallback((id?: number) => {
    setState(prev => ({ savedView: prev.savedView, revision: prev.revision + 1, createdId: prev.savedView ? id : undefined }))
  }, [])
  return { savedView, setSavedView, revision, createdId, refreshView }
}

export function ViewResultsPanel({
  view,
  revision,
  createdId,
  onEdit,
  onOpenItem,
}: {
  view: SavedViewDto
  revision: number
  createdId?: number
  onEdit: () => void
  onOpenItem: (item: Record<string, unknown>) => void
}) {
  const [items, setItems] = useState<Record<string, unknown>[]>([])
  const [meta, setMeta] = useState<(Omit<ViewResultResponse, 'items'> & { checkId?: number }) | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState('')
  const seqRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const scrollKey = `${view.resourceKind}:${view.id}`

  const load = useCallback(async (cursor?: string | null, checkId?: number) => {
    abortRef.current?.abort()
    const ctrl = new AbortController()
    abortRef.current = ctrl
    const seq = ++seqRef.current
    if (cursor) setLoadingMore(true)
    else { setLoading(true); setError('') }
    try {
      const res = await viewsApi.results(view.id, { limit: 20, cursor, checkId, signal: ctrl.signal })
      if (seq !== seqRef.current) return
      const { items: pageItems, ...rest } = res
      setMeta({ ...rest, checkId })
      setItems((prev) => (cursor ? [...prev, ...pageItems] : pageItems))
      setError('')
      if (!cursor) restoreScrollPos(scrollKey)
    } catch (err) {
      if (ctrl.signal.aborted || seq !== seqRef.current) return
      setError((err as Error)?.message || t('加载失败'))
    } finally {
      if (seq === seqRef.current) {
        setLoading(false)
        setLoadingMore(false)
      }
    }
  }, [view.id, scrollKey])

  useEffect(() => {
    void load(null, createdId)
    return () => {
      saveScrollPos(scrollKey)
      abortRef.current?.abort()
    }
  }, [load, revision, view.version, scrollKey, createdId])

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
        <div className="sv-banner" role="status">
          {meta.matches ? t('已创建，符合当前视图筛选条件') : t('已创建但不在当前视图')}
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

      {loading ? (
        <div className="empty"><Spinner /></div>
      ) : error ? (
        <div className="sv-banner is-error" role="alert">
          <AlertTriangle size={15} />
          <span style={{ flex: 1 }}>{t('查询失败：{msg}', { msg: error })}</span>
          <button type="button" className="btn btn-sm" onClick={() => load(null, createdId)}>{t('重试')}</button>
        </div>
      ) : meta?.stale ? (
        <div style={{ padding: '16px 0', color: 'var(--danger)', fontSize: 13 }}>
          {t('当前视图引用的条件已失效，未退化为全量记录。请点击「编辑条件」修复或移除失效引用。')}
        </div>
      ) : items.length === 0 ? (
        <div style={{ padding: '16px 0', color: 'var(--muted)', fontSize: 13 }}>
          {t('当前筛选条件下暂无匹配记录')}
        </div>
      ) : (
        <div className="sv-result-list">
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
          <button type="button" className="btn btn-ghost btn-sm" disabled={loadingMore} onClick={() => load(meta.nextCursor)}>
            {loadingMore ? t('加载中…') : t('加载更多（已显示 {shown} / 共 {total}）', { shown: items.length, total: meta.total })}
          </button>
        </div>
      )}
    </section>
  )
}
