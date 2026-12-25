export const DEFAULT_PAGE_LIMIT = 500
export const MAX_PAGE_LIMIT = 500

export type PageParams = {
  limit: number
  offset: number
}

export type PageResult<T> = {
  items: T[]
  total: number
  offset: number
  hasMore: boolean
}

/**
 * 解析并严格归一化分页查询参数：
 * - 缺失 / 非数字 / NaN / Infinity → 回落默认值
 * - limit 限制在 [1, maxLimit]
 * - offset 限制在 [0, Number.MAX_SAFE_INTEGER]
 */
export function parsePageParams(
  rawLimit?: string | null,
  rawOffset?: string | null,
  defaultLimit = DEFAULT_PAGE_LIMIT,
  maxLimit = MAX_PAGE_LIMIT,
): PageParams {
  const safeMax = Math.max(1, Math.floor(maxLimit))
  const safeDefault = Math.min(safeMax, Math.max(1, Math.floor(defaultLimit)))

  const parsedLimit = rawLimit !== undefined && rawLimit !== null && rawLimit.trim() !== ''
    ? Number(rawLimit)
    : NaN
  const parsedOffset = rawOffset !== undefined && rawOffset !== null && rawOffset.trim() !== ''
    ? Number(rawOffset)
    : NaN

  const limit = Number.isFinite(parsedLimit)
    ? Math.min(safeMax, Math.max(1, Math.floor(parsedLimit)))
    : safeDefault

  const offset = Number.isFinite(parsedOffset) && parsedOffset > 0
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(parsedOffset))
    : 0

  return { limit, offset }
}

/** 构造统一分页结果值对象 */
export function toPageResult<T>(items: T[], total: number, offset: number): PageResult<T> {
  const safeTotal = Math.max(0, Math.floor(total))
  const safeOffset = Math.max(0, Math.floor(offset))
  return {
    items,
    total: safeTotal,
    offset: safeOffset,
    hasMore: safeOffset + items.length < safeTotal,
  }
}

/** 生成兼容原有数组响应结构的分页元信息响应头 */
export function paginationHeaders(total: number, offset: number, returned: number): Record<string, string> {
  const safeTotal = Math.max(0, Math.floor(total))
  const hasMore = offset + returned < safeTotal
  return {
    'X-Total-Count': String(safeTotal),
    'X-Has-More': hasMore ? 'true' : 'false',
  }
}
