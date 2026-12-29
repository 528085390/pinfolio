import { useLayoutEffect, useRef, useState } from 'react'
import { searchScopes, type SearchGroup } from '../../../shared/search'
import { api } from '../../lib/api'

type Group = SearchGroup & { more?: 'loading' | 'error' }

export function useSearch(term: string, mail: boolean) {
  const [groups, setGroups] = useState<Group[]>([])
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const generation = useRef(0)

  useLayoutEffect(() => {
    setGroups([])
    setFailed(false)
    setLoading(Boolean(term))
    if (!term) return
    const current = ++generation.current
    const timer = setTimeout(async () => {
      try {
        const result = await api.searchQuery({ q: term, scopes: mail ? searchScopes : undefined })
        if (generation.current === current) setGroups(result.groups)
      } catch {
        if (generation.current === current) setFailed(true)
      } finally {
        if (generation.current === current) setLoading(false)
      }
    }, 170)
    return () => { ++generation.current; clearTimeout(timer) }
  }, [term, mail, attempt])

  function retry() {
    if (failed && !loading) setAttempt(n => n + 1)
  }

  async function loadMore({ scope, nextCursor, more }: Group) {
    if (!nextCursor || more === 'loading') return
    const current = generation.current
    // 同组游标只消费一次。其他组可以同时续页，切词、切范围和关闭均使旧请求失效。
    function patch(update: (group: Group) => Group) {
      if (generation.current !== current) return
      setGroups(prev => prev.map(g => g.scope === scope && g.nextCursor === nextCursor ? update(g) : g))
    }
    patch(g => ({ ...g, more: 'loading' }))
    try {
      const { groups: [page] } = await api.searchQuery({ q: term, scopes: [scope], cursor: nextCursor })
      patch(g => ({ ...page, items: [...g.items, ...page.items] }))
    } catch {
      patch(g => ({ ...g, more: 'error' }))
    }
  }
  return { groups, loading, failed, retry, loadMore }
}
