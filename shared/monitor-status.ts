interface MonitorState {
  active: boolean
  status: number | null
  pushWatch?: { state: string }
}

/** 当前态用于统计与筛选。保留真实心跳状态供执行结果与历史可用率使用。 */
export function monitorBucket(m: MonitorState) {
  if (!m.active) return 'paused'
  if (m.pushWatch?.state === 'missing') return 'down'
  if (m.pushWatch?.state === 'waiting_first') return 'pending'
  if (m.status === 1) return 'up'
  if (m.status === 0) return 'down'
  if (m.status === 2) return 'pending'
  return null
}

export function countMonitorStates(monitors: MonitorState[]) {
  const counts = { up: 0, down: 0, pending: 0, paused: 0 }
  for (const m of monitors) {
    const state = monitorBucket(m)
    if (state) counts[state]++
  }
  return counts
}
