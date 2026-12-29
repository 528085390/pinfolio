/**
 * 续费分桶、筛选与首页预览汇总（纯函数，零 DB / HTTP / DOM 依赖）。
 * 服务端 /api/renewals、资产页续费工作台与今日工作台共用本模块，保证单一真源。
 */

export type RenewalBucket = 'overdue' | 'week' | 'month' | 'invalid'
export type RenewalFilter = 'all' | 'next30' | RenewalBucket
export type RenewalCounts = Record<RenewalBucket, number>

export const RENEWAL_BUCKETS: readonly RenewalBucket[] = ['overdue', 'week', 'month', 'invalid']
export const RENEWAL_FILTERS: readonly RenewalFilter[] = ['all', 'next30', ...RENEWAL_BUCKETS]

export function isRenewalFilter(value: unknown): value is RenewalFilter {
  return typeof value === 'string' && (RENEWAL_FILTERS as readonly string[]).includes(value)
}

export function bucketFor(days: number | null): RenewalBucket | null {
  if (days === null) return 'invalid'
  return days < 0 ? 'overdue' : days <= 7 ? 'week' : days <= 30 ? 'month' : null
}

export function matchesRenewalFilter(bucket: RenewalBucket, filter: RenewalFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'next30') return bucket === 'week' || bucket === 'month'
  return bucket === filter
}

export function next30Total(counts: Pick<RenewalCounts, 'week' | 'month'>): number {
  return counts.week + counts.month
}

export function allDueTotal(counts: RenewalCounts): number {
  return counts.overdue + counts.week + counts.month + counts.invalid
}

export function renewalFilterCount(counts: RenewalCounts, filter: RenewalFilter): number {
  if (filter === 'all') return allDueTotal(counts)
  if (filter === 'next30') return next30Total(counts)
  return counts[filter]
}

export type RenewalPreviewPage<T> = {
  items: T[]
  total?: number
  counts?: RenewalCounts
  next30?: number
}

/**
 * 合并 week（0–7 天）与 month（8–30 天）预览页，保留精确 next30 总数与独立 overdue / invalid 计数。
 * 逾期资产不会混入 total（未来 30 天）。
 */
export function combineUpcomingRenewals<T>(
  week: RenewalPreviewPage<T>,
  month: RenewalPreviewPage<T>,
  limit = 5,
): {
  items: T[]
  total: number
  remaining: number
  counts: RenewalCounts
} {
  const safeLimit = Math.max(0, limit)
  const items = [...week.items, ...month.items].slice(0, safeLimit)
  const weekCount = week.counts?.week ?? month.counts?.week ?? week.total ?? week.items.length
  const monthCount = week.counts?.month ?? month.counts?.month ?? month.total ?? month.items.length
  const overdue = week.counts?.overdue ?? month.counts?.overdue ?? 0
  const invalid = week.counts?.invalid ?? month.counts?.invalid ?? 0
  const total = week.next30 ?? month.next30 ?? (weekCount + monthCount)
  return {
    items,
    total,
    remaining: Math.max(0, total - items.length),
    counts: { overdue, week: weekCount, month: monthCount, invalid },
  }
}

/** 从 /assets 查询串解析续费工作台初始筛选（无效值忽略）。 */
export function parseRenewalFilterParam(search: string): RenewalFilter | null {
  const raw = new URLSearchParams(search).get('renewals')
  return isRenewalFilter(raw) ? raw : null
}
