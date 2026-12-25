export const TAG_COLORS = ['#b45309', '#0f766e', '#7c3aed', '#be123c', '#0369a1', '#4d7c0f', '#a16207', '#c2410c', '#0e7490', '#9333ea']

/** 同一个标签名永远得到同一种颜色：对码点做 31 进制滚动哈希再取模。 */
export function tagColor(name: string): string {
  let h = 0
  for (const ch of name) h = (h * 31 + (ch.codePointAt(0) || 0)) >>> 0
  return TAG_COLORS[h % TAG_COLORS.length]
}
