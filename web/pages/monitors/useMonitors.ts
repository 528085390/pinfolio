import { useCallback, useEffect, useMemo, useState } from 'react'
import { api, type KumaMeta, type MonitorSummary, type MonitorsPayload } from '../../lib/api'
import { fetchMonitorsShared } from '../../lib/monitors'
import { useVisibilityPoll } from '../../lib/visibility-poll'

/**
 * 观测页的数据与视图状态：拉取（带 force）、30 秒轮询、分组/状态/关键词筛选、
 * 从异常通知跳过来时的定位高亮。
 *
 * 两个「别改回去」的点：
 * 1. `load(true)` 只给手动刷新用——30 秒轮询必须走缓存，否则每次都要去戳 Kuma 那个 5–30 秒的慢接口（坑 9）。
 * 2. 抽屉开着时必须停轮询：详情里是表单，后台刷新会把用户正在改的值冲掉。
 */
export function useMonitors({
  onSummary,
  focusId = null,
  onFocusDone,
}: {
  onSummary?: (s: MonitorSummary) => void
  /** 要从异常通知跳过来的观测项 id */
  focusId?: number | null
  /** 定位+高亮做完后回调，让上层把 focusId 清掉 */
  onFocusDone?: () => void
}) {
  const [data, setData] = useState<MonitorsPayload | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [group, setGroup] = useState<number | ''>('')
  const [status, setStatus] = useState('')
  const [searchInput, setSearchInput] = useState('')
  const [q, setQ] = useState('')
  const [view, setView] = useState<'grid' | 'table'>('grid')
  const [auto, setAuto] = useState(true)
  const [tick, setTick] = useState(0)
  // 打开的观测项详情（null = 抽屉关着）
  const [openId, setOpenId] = useState<number | null>(null)
  // 连的是哪个 Kuma、到底配没配（拉不到就当「配了、fork」，保持老行为）
  const [meta, setMeta] = useState<KumaMeta | null>(null)

  useEffect(() => {
    let alive = true
    api.monitors.meta().then((m) => { if (alive) setMeta(m) }).catch(() => { if (alive) setMeta(null) })
    return () => { alive = false }
  }, [])

  useEffect(() => {
    const t = setTimeout(() => setQ(searchInput.trim()), 200)
    return () => clearTimeout(t)
  }, [searchInput])

  // force=true 才绕过共享短缓存（手动点刷新）；30 秒轮询复用共享请求，避免与通知轮询重复打接口
  const load = useCallback(async (force = false) => {
    setLoading(true)
    try {
      const d = await fetchMonitorsShared(force)
      setData(d)
      setError(d.error || '')
      if (d.summary) onSummary?.(d.summary)
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setLoading(false)
    }
  }, [onSummary])

  useEffect(() => { load() }, [load, tick])

  // 从右上角异常通知点进来：清掉可能挡住它的筛选条件 → 滚到那张卡片 → 闪一下
  useEffect(() => {
    if (focusId === null || !data) return
    const el = document.getElementById('monitor-' + focusId)
    if (!el) {
      if (group !== '' || status !== '' || searchInput !== '') {
        setGroup('')
        setStatus('')
        setSearchInput('')
        return
      }
      onFocusDone?.()
      return
    }
    el.scrollIntoView({ block: 'center' })
    el.classList.add('flash')
    const t = setTimeout(() => {
      el.classList.remove('flash')
      onFocusDone?.()
    }, 1600)
    return () => {
      clearTimeout(t)
      el.classList.remove('flash')
    }
  }, [focusId, data, group, status, searchInput, q, view, onFocusDone])

  // 抽屉开着或页面隐藏时停掉 30s 轮询：详情里有表单，后台刷新会把用户正在改的值冲掉；切回前台立即刷新
  useVisibilityPoll(() => setTick((n) => n + 1), 30000, auto && openId === null)

  const groups = data?.groups || []
  const all = useMemo(() => groups.flatMap((g) => g.monitors), [groups])

  const visible = useMemo(() => {
    const term = q.toLowerCase()
    return groups
      .filter((g) => group === '' || g.id === group)
      .map((g) => ({
        ...g,
        monitors: g.monitors.filter((m) => {
          if (status === 'paused') {
            if (m.active) return false
          } else if (status === 'up') {
            if (!m.active || m.status !== 1) return false
          } else if (status === 'down') {
            if (!m.active || m.status !== 0) return false
          } else if (status === 'pending') {
            if (!m.active || m.status !== 2) return false
          }
          if (term && !(m.name + ' ' + m.group + ' ' + m.msg).toLowerCase().includes(term)) return false
          return true
        }),
      }))
      .filter((g) => g.monitors.length > 0)
  }, [groups, group, status, q])

  const statusCounts = useMemo(() => {
    let up = 0
    let down = 0
    let pending = 0
    let paused = 0
    for (const m of all) {
      if (!m.active) { paused++; continue }
      if (m.status === 1) up++
      else if (m.status === 0) down++
      else if (m.status === 2) pending++
    }
    return { up, down, pending, paused }
  }, [all])

  const shown = visible.flatMap((g) => g.monitors)
  const summary = data?.summary

  const clearFilters = useCallback(() => {
    setGroup('')
    setStatus('')
    setSearchInput('')
  }, [])

  return {
    data, loading, error, summary, meta,
    group, setGroup, status, setStatus,
    searchInput, setSearchInput, q,
    view, setView, auto, setAuto,
    openId, setOpenId,
    groups, all, visible, shown, statusCounts,
    load, clearFilters,
  }
}

export type MonitorsState = ReturnType<typeof useMonitors>
