export const PAGE_SIZE = 500

/** 合并下一页记录，按 id 去重并保持原有顺序（防翻页期间新数据插入导致重复卡片） */
export function mergeUniqueById<T extends { id: number }>(prev: T[], next: T[]): T[] {
  if (next.length === 0) return prev
  const seen = new Set(prev.map((item) => item.id))
  const out = prev.slice()
  for (const item of next) {
    if (!seen.has(item.id)) {
      seen.add(item.id)
      out.push(item)
    }
  }
  return out
}

/**
 * 写操作后重新拉取到指定深度：后端单页上限为 PAGE_SIZE (500)，
 * 因此用多个顺序分页请求拼满 targetCount（至少 1 页），避免翻到第 2 页后操作跳回前 500 条。
 */
export async function fetchUpToDepth<T extends { id: number }>(
  fetchPage: (limit: number, offset: number) => Promise<{ items: T[]; total: number; hasMore: boolean }>,
  targetCount: number,
  pageSize = PAGE_SIZE,
): Promise<{ items: T[]; total: number; hasMore: boolean }> {
  const goal = Math.max(pageSize, targetCount)
  let items: T[] = []
  let total = 0
  let hasMore = false
  let offset = 0
  while (offset < goal) {
    const page = await fetchPage(pageSize, offset)
    total = page.total
    hasMore = page.hasMore
    items = offset === 0 ? page.items : mergeUniqueById(items, page.items)
    if (!page.hasMore || page.items.length === 0) break
    offset += page.items.length
  }
  return { items, total, hasMore }
}
