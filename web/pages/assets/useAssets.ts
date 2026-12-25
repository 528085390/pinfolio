import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, type Asset, type Tag } from '../../lib/api'
import { fetchUpToDepth, mergeUniqueById, PAGE_SIZE } from '../../lib/pagination'
import { usedTagsOf } from './meta'

/** 资产页的数据与视图状态：拉取（筛选变了就重拉）、分页续载、搜索防抖、标签栏统计 */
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

  const load = useCallback(async () => {
    const seq = ++reqSeqRef.current
    setLoading(true)
    setLoadingMore(false)
    try {
      const page = await api.assets.listPage({ q, kind, status, tag, limit: PAGE_SIZE, offset: 0 })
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
  }, [q, kind, status, tag])

  const loadMore = useCallback(async () => {
    if (loading || loadingMore || !hasMore) return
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
  }, [loading, loadingMore, hasMore, q, kind, status, tag, assets.length])

  useEffect(() => { load() }, [load])

  const usedTags = useMemo(() => usedTagsOf(tags), [tags])

  const reloadKeepingDepth = useCallback(async () => {
    const seq = ++reqSeqRef.current
    setLoading(true)
    setLoadingMore(false)
    try {
      const page = await fetchUpToDepth(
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
  }, [q, kind, status, tag])

  // 抽屉保存后：按当前已加载深度重拉列表 + 刷新全局 meta（标签计数/统计数字）
  const onSaved = useCallback(() => {
    reloadKeepingDepth()
    refreshMeta()
  }, [reloadKeepingDepth, refreshMeta])

  const filtered = !!(q || kind || status || tag)

  return {
    assets, total, hasMore, loading, loadingMore, error, filtered,
    kind, setKind, status, setStatus, tag, setTag,
    searchInput, setSearchInput, q, view, setView,
    usedTags, load, loadMore, onSaved,
  }
}

export type AssetsState = ReturnType<typeof useAssets>
