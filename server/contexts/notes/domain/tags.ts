/**
 * 标签的纯函数：配色、正文里的 #标签 解析、预设标签（纯领域层，零 DB / HTTP / FS 依赖）。
 */
import { NOTE_TAG_RE } from '../../../../shared/note-tags.js'
import { TAG_COLORS, tagColor } from '../../../shared/domain/tag-color.js'

export { TAG_COLORS, tagColor }

export function extractTags(text: string): string[] {
  const out = new Set<string>()
  for (const m of text.matchAll(NOTE_TAG_RE)) {
    if (m[1]) out.add(m[1])
  }
  return [...out]
}

export const PRESET_TAGS: [string, string][] = [
  ['待办', '#d97706'],
  ['想法', '#7c3aed'],
  ['阅读', '#0369a1'],
  ['工作', '#0f766e'],
  ['学习', '#4d7c0f'],
  ['生活', '#15803d'],
  ['灵感', '#a16207'],
  ['重要', '#b91c1c'],
  ['整理', '#65a30d'],
  ['运维', '#57534e'],
  ['账号', '#be123c'],
  ['购物', '#c2410c'],
]
