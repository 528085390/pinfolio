import { useCallback, useEffect, useRef, useState } from 'react'
import { api, type Note, type NoteScopeFilter } from '../../lib/api'
import { fetchUpToDepth, mergeUniqueById, PAGE_SIZE } from '../../lib/pagination'
import { useNoteEdit } from './useNoteEdit'
import { t } from '../../lib/i18n'

export type DoneFilter = '' | '0' | '1'

/** 规范化便签列表筛选键：只有当 fetched 列表的键与当前筛选一致时，才能对已选 ID 做失效调和。 */
export function notesFilterKey(p: {
  archivedMode: boolean
  scopeFilter: NoteScopeFilter
  tag: string | null
  doneFilter: DoneFilter
  pinnedOnly: boolean
  q: string
}): string {
  return JSON.stringify([p.archivedMode, p.scopeFilter, p.tag ?? '', p.doneFilter, p.pinnedOnly, p.q])
}

/** 便签列表 + 筛选 + 单条操作。草稿输入框的状态在 useComposer 里，不在这里。 */
export function useNotes(
  refreshMeta: (id?: number, reason?: 'created' | 'saved') => void,
  active: boolean,
  onNoteMutated?: (note: Note) => void,
) {
  const [notes, setNotes] = useState<Note[]>([])
  const [total, setTotal] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState('')
  const [searchInput, setSearchInput] = useState('')
  const [q, setQ] = useState('')
  const [tag, setTag] = useState<string | null>(null)
  const [pinnedOnly, setPinnedOnly] = useState(false)
  const [doneFilter, setDoneFilter] = useState<DoneFilter>('')
  const [scopeFilter, setScopeFilter] = useState<NoteScopeFilter>('normal')
  const [archivedMode, setArchivedMode] = useState(false)
  const [loadedKey, setLoadedKey] = useState('')
  // 已加载列表对应的归档视图状态：切换普通/归档时三者未对齐前不渲染旧数据，避免用新视图动作渲染旧记录。
  const [loadedArchivedMode, setLoadedArchivedMode] = useState<boolean | null>(null)
  const reqSeqRef = useRef(0)
  const mountedRef = useRef(true)
  const loadedCountRef = useRef(0)

  useEffect(() => {
    loadedCountRef.current = notes.length
  }, [notes.length])

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    const timer = setTimeout(() => setQ(searchInput.trim()), 220)
    return () => clearTimeout(timer)
  }, [searchInput])

  const load = useCallback(async () => {
    const seq = ++reqSeqRef.current
    const reqKey = notesFilterKey({ archivedMode, scopeFilter, tag, doneFilter, pinnedOnly, q })
    setLoading(true)
    setLoadingMore(false)
    try {
      const page = await api.notes.listPage({
        q,
        tag: tag || undefined,
        pinned: pinnedOnly ? '1' : undefined,
        done: doneFilter || undefined,
        archived: archivedMode ? '1' : undefined,
        scope: archivedMode ? 'all' : scopeFilter,
        limit: PAGE_SIZE,
        offset: 0,
      })
      if (seq !== reqSeqRef.current || !mountedRef.current) return
      setNotes(page.items)
      setTotal(page.total)
      setHasMore(page.hasMore)
      setLoadedKey(reqKey)
      setLoadedArchivedMode(archivedMode)
      setError('')
    } catch (e: any) {
      if (seq !== reqSeqRef.current || !mountedRef.current) return
      setError(e.message)
    } finally {
      if (seq === reqSeqRef.current && mountedRef.current) setLoading(false)
    }
  }, [q, tag, pinnedOnly, doneFilter, scopeFilter, archivedMode])

  const reload = useCallback(async () => {
    const seq = ++reqSeqRef.current
    const reqKey = notesFilterKey({ archivedMode, scopeFilter, tag, doneFilter, pinnedOnly, q })
    setLoading(true)
    setLoadingMore(false)
    try {
      const page = await fetchUpToDepth(
        (limit, offset) => api.notes.listPage({
          q,
          tag: tag || undefined,
          pinned: pinnedOnly ? '1' : undefined,
          done: doneFilter || undefined,
          archived: archivedMode ? '1' : undefined,
          scope: archivedMode ? 'all' : scopeFilter,
          limit,
          offset,
        }),
        Math.max(PAGE_SIZE, loadedCountRef.current),
      )
      if (seq !== reqSeqRef.current || !mountedRef.current) return
      setNotes(page.items)
      setTotal(page.total)
      setHasMore(page.hasMore)
      setLoadedKey(reqKey)
      setLoadedArchivedMode(archivedMode)
      setError('')
    } catch (e: any) {
      if (seq !== reqSeqRef.current || !mountedRef.current) return
      setError(e.message)
    } finally {
      if (seq === reqSeqRef.current && mountedRef.current) setLoading(false)
    }
  }, [q, tag, pinnedOnly, doneFilter, scopeFilter, archivedMode])

  const loadMore = useCallback(async () => {
    if (loading || loadingMore || !hasMore) return
    const seq = reqSeqRef.current
    const reqKey = notesFilterKey({ archivedMode, scopeFilter, tag, doneFilter, pinnedOnly, q })
    setLoadingMore(true)
    try {
      const page = await api.notes.listPage({
        q,
        tag: tag || undefined,
        pinned: pinnedOnly ? '1' : undefined,
        done: doneFilter || undefined,
        archived: archivedMode ? '1' : undefined,
        scope: archivedMode ? 'all' : scopeFilter,
        limit: PAGE_SIZE,
        offset: notes.length,
      })
      if (seq !== reqSeqRef.current || !mountedRef.current) return
      setNotes((prev) => mergeUniqueById(prev, page.items))
      setTotal(page.total)
      setHasMore(page.hasMore)
      setLoadedKey(reqKey)
      setLoadedArchivedMode(archivedMode)
      setError('')
    } catch (e: any) {
      if (seq !== reqSeqRef.current || !mountedRef.current) return
      setError(e.message)
    } finally {
      if (seq === reqSeqRef.current && mountedRef.current) setLoadingMore(false)
    }
  }, [loading, loadingMore, hasMore, q, tag, pinnedOnly, doneFilter, scopeFilter, archivedMode, notes.length])

  useEffect(() => { if (active) void load() }, [load, active])

  // 快捷操作只重试原来选定的单个布尔值，不把旧正文写回。
  async function setFlag(n: Note, patch: Partial<Pick<Note, 'done' | 'pinned' | 'archived'>> & { archiveConfirmed?: boolean }) {
    try {
      return await api.notes.update(n.id, { ...patch, version: n.version })
    } catch (error) {
      if ((error as { status?: number }).status !== 409) throw error
      // 待验收成果归档需要显式确认，不能当作版本冲突自动重试绕过。
      if ((error as { code?: string }).code === 'result_note_in_review') throw error
      const fresh = await api.notes.get(n.id)
      return api.notes.update(n.id, { ...patch, version: fresh.version })
    }
  }

  async function togglePin(n: Note) {
    const saved = await setFlag(n, { pinned: !n.pinned })
    await reload()
    onNoteMutated?.(saved)
    return saved
  }

  async function archive(n: Note) {
    let saved: Note
    try {
      saved = await setFlag(n, { archived: true })
    } catch (error) {
      if ((error as { status?: number; code?: string }).code !== 'result_note_in_review') throw error
      // 待验收成果归档：先说明影响并请求明确确认；归档不删除便签、不解除任务关联。
      const msg = (error as Error).message + '\n\n' + t('是否仍要归档？归档不会删除该便签，也不会解除任务关联；之后仍可在任务历史中只读查看。')
      if (!confirm(msg)) return undefined
      saved = await setFlag(n, { archived: true, archiveConfirmed: true })
    }
    await reload()
    refreshMeta()
    onNoteMutated?.(saved)
    return saved
  }

  async function restore(n: Note) {
    const saved = await setFlag(n, { archived: false })
    await reload()
    refreshMeta()
    onNoteMutated?.(saved)
    return saved
  }

  // 归档视图是独立模式：清掉其它筛选，避免进来看到空列表还以为是归档丢了
  function toggleArchivedMode() {
    setArchivedMode((v) => !v)
    setTag(null)
    setPinnedOnly(false)
    setDoneFilter('')
  }

  async function toggleDone(n: Note) {
    const next = !n.done
    // 先本地翻转，卡片不会因为重新排序而跳到别处（双击时尤其重要）
    setNotes((prev) => prev.map((x) => (x.id === n.id ? { ...x, done: next } : x)))
    try {
      const saved = await setFlag(n, { done: next })
      setNotes(prev => prev.map(x => x.id === n.id && x.version < saved.version ? saved : x))
      // 只有正在按完成状态筛选时，才需要重新拉取让卡片离开/进入列表
      if (doneFilter !== '') await reload()
      onNoteMutated?.(saved)
      return saved
    } catch (e: any) {
      setNotes((prev) => prev.map((x) => (x.id === n.id ? { ...x, done: !next } : x)))
      setError(e.message)
      return undefined
    }
  }

  async function remove(n: Note) {
    if (!confirm(t('永久删除便签 #{id}？不可恢复，将同时解除附件与任务引用。', { id: n.id }))) return false
    try {
      // 携带当前版本与显式确认标记，服务端会再次核对「已归档 + 版本一致」，陈旧卡片无法误删。
      await api.notes.remove(n.id, n.version)
    } catch (e) {
      const status = (e as { status?: number }).status
      if (status === 409 || status === 404) {
        await reload()
        refreshMeta()
      }
      throw e
    }
    await reload()
    refreshMeta()
    return true
  }

  const edit = useNoteEdit(reload, (saved) => {
    refreshMeta()
    if (saved) onNoteMutated?.(saved)
  }, setError)
  const pinned = notes.filter((n) => n.pinned)
  const rest = notes.filter((n) => !n.pinned)

  return {
    notes, total, hasMore, loading, loadingMore, loadedKey, loadedArchivedMode, error, setError,
    searchInput, setSearchInput, q,
    tag, setTag, pinnedOnly, setPinnedOnly, doneFilter, setDoneFilter,
    scopeFilter, setScopeFilter,
    archivedMode, toggleArchivedMode,
    edit,
    reload, loadMore,
    togglePin, archive, restore, toggleDone, remove,
    pinned, rest,
  }
}
