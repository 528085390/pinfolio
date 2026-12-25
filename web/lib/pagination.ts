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
