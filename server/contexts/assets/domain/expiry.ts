/**
 * 资产到期计算与分类（纯领域逻辑，零 DB / HTTP / FS 依赖）。
 * 服务端 /api/stats 与资产领域用例共用本模块，保证单一真源。
 */

export const EXPIRING_SOON_DAYS = 30
export const EXPIRING_PREVIEW_LIMIT = 8

export type ExpiryStatus = 'expired' | 'soon' | 'normal'

export type ExpiringAssetCandidate = {
  id: number
  name: string
  kind: string
  status?: string
  expiresAt: string | null | undefined
}

export type ExpiringAssetEntry = {
  id: number
  name: string
  kind: string
  expiresAt: string
  days: number
}

export type ExpirySummary = {
  expiringSoon: number
  expired: number
  expiring: ExpiringAssetEntry[]
}

/** 距离 date（YYYY-MM-DD）还有几天；今天 = 0，过期 = 负数，解析不了 = null。 */
export function daysLeft(date: string, now?: Date): number | null {
  const today = now ? new Date(now.getTime()) : new Date()
  today.setHours(0, 0, 0, 0)
  const d = new Date(date + 'T00:00:00')
  if (isNaN(d.getTime())) return null
  return Math.round((d.getTime() - today.getTime()) / 86400000)
}

/** 根据剩余天数分类到期状态 */
export function classifyExpiry(days: number | null): ExpiryStatus | null {
  if (days === null) return null
  if (days < 0) return 'expired'
  if (days <= EXPIRING_SOON_DAYS) return 'soon'
  return 'normal'
}

/**
 * 全量到期汇总（排除 retired 与空/非法日期），不受预览条数截断影响。
 */
export function summarizeExpiry(
  rows: ExpiringAssetCandidate[],
  opts: { now?: Date; previewLimit?: number } = {},
): ExpirySummary {
  const previewLimit = opts.previewLimit ?? EXPIRING_PREVIEW_LIMIT
  const expiring: ExpiringAssetEntry[] = []
  let expiringSoon = 0
  let expired = 0

  for (const row of rows) {
    if (row.status === 'retired') continue
    if (!row.expiresAt) continue
    const days = daysLeft(row.expiresAt, opts.now)
    if (days === null) continue
    const kind = classifyExpiry(days)
    if (kind === 'expired') expired++
    else if (kind === 'soon') expiringSoon++
    expiring.push({ id: row.id, name: row.name, kind: row.kind, expiresAt: row.expiresAt, days })
  }

  return {
    expiringSoon,
    expired,
    expiring: expiring.slice(0, previewLimit),
  }
}
