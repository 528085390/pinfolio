import type { PushWatchRecord } from '../domain/push-watch.js'

// 列名无重叠。列表与详情均用同一条查询读取监视状态。
export const MONITORS_WITH_WATCH = `SELECT m.*, w.grace_s, w.armed_at, w.last_received_at,
  w.missing_since, w.notified_at FROM monitors m LEFT JOIN push_watch w ON w.monitor_id = m.id`

const iso = (v: string | Date) => v instanceof Date ? v.toISOString() : v

export function watchRow(row: Record<string, any>): PushWatchRecord | undefined {
  if (!row.armed_at) return undefined
  return {
    graceS: Number(row.grace_s),
    armedAt: iso(row.armed_at),
    lastReceivedAt: row.last_received_at ? iso(row.last_received_at) : null,
    missingSince: row.missing_since ? iso(row.missing_since) : null,
    notifiedAt: row.notified_at ? iso(row.notified_at) : null,
  }
}
