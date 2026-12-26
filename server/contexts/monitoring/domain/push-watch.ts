export interface PushWatchRecord {
  graceS: number
  armedAt: string
  lastReceivedAt: string | null
  missingSince: string | null
  notifiedAt: string | null
}

export interface PushWatchSummary extends Omit<PushWatchRecord, 'armedAt'> {
  enabled: boolean
  state: 'waiting_first' | 'ok' | 'missing' | 'paused'
  armedAt: string | null
  nextDeadlineAt: string | null
}

export function summarizeWatch(m: {
  active: number | boolean
  interval: number
  watch?: PushWatchRecord
}): PushWatchSummary {
  const w = m.watch
  const start = w && Math.max(Date.parse(w.armedAt), Date.parse(w.lastReceivedAt ?? w.armedAt))
  return {
    enabled: !!w,
    state: !m.active || !w ? 'paused' : w.missingSince ? 'missing'
      : !w.lastReceivedAt || Date.parse(w.lastReceivedAt) < Date.parse(w.armedAt) ? 'waiting_first' : 'ok',
    graceS: w?.graceS ?? 60,
    armedAt: w?.armedAt ?? null,
    lastReceivedAt: w?.lastReceivedAt ?? null,
    missingSince: w?.missingSince ?? null,
    notifiedAt: w?.notifiedAt ?? null,
    nextDeadlineAt: w && m.active && start !== undefined
      ? new Date(start + (m.interval + w.graceS) * 1000).toISOString()
      : null,
  }
}
