import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, type Asset, type Tag } from '../../lib/api'
import { expiry } from '../../lib/format'
import { fetchUpToDepth, mergeUniqueById, PAGE_SIZE } from '../../lib/pagination'
import { usedTagsOf } from './meta'

export type ExpiryFilter = '' | 'soon' | 'expired'

function matchesExpiry(a: Asset, filter: ExpiryFilter): boolean {
  if (!filter) return true
  if (a.status === 'retired') return false
  const ex = expiry(a.expiresAt)
  if (!ex) return false
  if (filter === 'expired') return ex.days < 0
  return ex.days >= 0 && ex.days <= 30
}

/** 资产页的数据与视图状态：拉取（筛选变了就重拉）、分页续载、搜索防抖、标签栏统计与到期快速定位 */
export function useAssets({ tags, refreshMeta }: { tags: Tag[]; refreshMeta: () => void }) {
  const [assets, setAssets] = useState<Asset[]>([])
  const [total, setTotal] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState('')
  const [kind, setKind] = useState('')
  const [status, setStatus] = useState('')
  const [tag, setTag] = useState('')
  const [expiryFilter, setExpiryFilter] = useState<ExpiryFilter>('')
  const [searchInput, setSearchInput] = useState('')
  const [q, setQ] = useState('')
  const [view, setView] = useState<'grid' | 'table'>('grid')
  const reqSeqRef = useRef(0)
  const mountedRef = useRef(true)
  const loadedCountRef = useRef(0)

  useEffect(() => {
    loadedCountRef.current = assets.length
  }, [assets.length])

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    const t = setTimeout(() => setQ(searchInput.trim()), 220)
    return () => clearTimeout(t)
  }, [searchInput])

  // 到期筛选开启时拉全部分页（上限 20 页避免极端大库阻塞），保证不会漏掉第二页上的临期/已过期资产
  const fetchAllMatching = useCallback(async () => {
    const all: Asset[] = []
    let offset = 0
    let lastTotal = 0
    for (let i = 0; i < 20; i++) {
      const page = await api.assets.listPage({ q, kind, status, tag, limit: PAGE_SIZE, offset })
      lastTotal = page.total
      all.push(...page.items)
      if (!page.hasMore || page.items.length === 0) break
      offset += page.items.length
    }
    return { items: all, total: lastTotal, hasMore: false }
  }, [q, kind, status, tag])

  const load = useCallback(async () => {
    const seq = ++reqSeqRef.current
    setLoading(true)
    setLoadingMore(false)
    try {
      const page = expiryFilter
        ? await fetchAllMatching()
        : await api.assets.listPage({ q, kind, status, tag, limit: PAGE_SIZE, offset: 0 })
      if (seq !== reqSeqRef.current || !mountedRef.current) return
      setAssets(page.items)
      setTotal(page.total)
      setHasMore(page.hasMore)
      setError('')
    } catch (e: any) {
      if (seq !== reqSeqRef.current || !mountedRef.current) return
      setError(e.message)
    } finally {
      if (seq === reqSeqRef.current && mountedRef.current) setLoading(false)
    }
  }, [q, kind, status, tag, expiryFilter, fetchAllMatching])

  const loadMore = useCallback(async () => {
    if (loading || loadingMore || !hasMore || expiryFilter) return
    const seq = reqSeqRef.current
    setLoadingMore(true)
    try {
      const page = await api.assets.listPage({ q, kind, status, tag, limit: PAGE_SIZE, offset: assets.length })
      if (seq !== reqSeqRef.current || !mountedRef.current) return
      setAssets((prev) => mergeUniqueById(prev, page.items))
      setTotal(page.total)
      setHasMore(page.hasMore)
      setError('')
    } catch (e: any) {
      if (seq !== reqSeqRef.current || !mountedRef.current) return
      setError(e.message)
    } finally {
      if (seq === reqSeqRef.current && mountedRef.current) setLoadingMore(false)
    }
  }, [loading, loadingMore, hasMore, expiryFilter, q, kind, status, tag, assets.length])

  useEffect(() => { load() }, [load])

  const usedTags = useMemo(() => usedTagsOf(tags), [tags])

  const visibleAssets = useMemo(() => {
    if (!expiryFilter) return assets
    return assets
      .filter((a) => matchesExpiry(a, expiryFilter))
      .slice()
      .sort((a, b) => (expiry(a.expiresAt)?.days ?? 99999) - (expiry(b.expiresAt)?.days ?? 99999))
  }, [assets, expiryFilter])

  const reloadKeepingDepth = useCallback(async () => {
    const seq = ++reqSeqRef.current
    setLoading(true)
    setLoadingMore(false)
    try {
      const page = expiryFilter
        ? await fetchAllMatching()
        : await fetchUpToDepth(
            (limit, offset) => api.assets.listPage({ q, kind, status, tag, limit, offset }),
            Math.max(PAGE_SIZE, loadedCountRef.current),
          )
      if (seq !== reqSeqRef.current || !mountedRef.current) return
      setAssets(page.items)
      setTotal(page.total)
      setHasMore(page.hasMore)
      setError('')
    } catch (e: any) {
      if (seq !== reqSeqRef.current || !mountedRef.current) return
      setError(e.message)
    } finally {
      if (seq === reqSeqRef.current && mountedRef.current) setLoading(false)
    }
  }, [q, kind, status, tag, expiryFilter, fetchAllMatching])

  // 抽屉保存后：按当前已加载深度重拉列表 + 刷新全局 meta（标签计数/统计数字）
  const onSaved = useCallback(() => {
    reloadKeepingDepth()
    refreshMeta()
  }, [reloadKeepingDepth, refreshMeta])

  const clearFilters = useCallback(() => {
    setKind('')
    setStatus('')
    setTag('')
    setExpiryFilter('')
    setSearchInput('')
  }, [])

  const filtered = !!(q || kind || status || tag || expiryFilter)

  return {
    assets: visibleAssets, total, hasMore: expiryFilter ? false : hasMore, loading, loadingMore, error, filtered,
    kind, setKind, status, setStatus, tag, setTag,
    expiryFilter, setExpiryFilter,
    searchInput, setSearchInput, q, view, setView,
    usedTags, load, loadMore, onSaved, clearFilters,
  }
}

export type AssetsState = ReturnType<typeof useAssets>
