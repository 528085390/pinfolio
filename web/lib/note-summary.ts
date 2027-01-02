export const NOTE_SUMMARY_MAX_LENGTH = 72

const HEADING_RE = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/
const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})/

function collapseAndTruncate(raw: string, maxLen: number): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim()
  if (!collapsed) return ''
  const chars = Array.from(collapsed)
  return chars.length > maxLen ? chars.slice(0, maxLen).join('') + '…' : collapsed
}

/**
 * @deprecated 旧版标题提取工具（无敏感信息脱敏）。新代码请改用 `shared/note-preview.ts` 中的
 * `noteHeading` / `noteSummary` / `redactPreviewSecrets`。保留仅为兼容既有单测。
 *
 * 提取便签的短标题/摘要，供确认弹窗与回执弹窗复用，避免渲染整篇长正文。
 * 规则：优先首个 Markdown ATX 标题（跳过代码块）；无标题时取首个非空行；最终按 Unicode 字符截断到 maxLen 左右。
 */
export function extractNoteTitle(content: string, maxLen: number = NOTE_SUMMARY_MAX_LENGTH): string {
  if (!content) return ''
  const lines = content.replace(/\r\n?/g, '\n').split('\n')

  let inFence = false
  let fenceChar = ''
  let fenceLen = 0
  let firstNonEmpty = ''
  let firstNonFence = ''

  for (const line of lines) {
    const trimmed = line.trim()
    if (!firstNonEmpty && trimmed) firstNonEmpty = trimmed

    const fenceMatch = FENCE_RE.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[1]!
      if (!inFence) {
        inFence = true
        fenceChar = marker[0]!
        fenceLen = marker.length
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && trimmed.replace(new RegExp(`\\${fenceChar}`, 'g'), '').trim() === '') {
        inFence = false
        fenceChar = ''
        fenceLen = 0
      }
      continue
    }

    if (!firstNonFence && trimmed) firstNonFence = trimmed

    if (!inFence) {
      const headingMatch = HEADING_RE.exec(line)
      if (headingMatch) {
        const heading = collapseAndTruncate(headingMatch[1]!, maxLen)
        if (heading) return heading
      }
    }
  }

  return collapseAndTruncate(firstNonFence || firstNonEmpty, maxLen)
}
