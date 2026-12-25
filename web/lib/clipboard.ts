/**
 * 安全复制纯文本到剪贴板：优先 Clipboard API，不支持或被拒绝时回退临时 textarea，
 * 并在 finally 中保证清理 DOM 节点，绝不留脏元素。
 */
export async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // 回退到临时 textarea
    }
  }
  if (typeof document === 'undefined' || !document.body) return false
  let el: HTMLTextAreaElement | null = null
  try {
    el = document.createElement('textarea')
    el.value = text
    el.setAttribute('readonly', '')
    el.style.position = 'fixed'
    el.style.opacity = '0'
    document.body.appendChild(el)
    el.select()
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    if (el && el.parentNode) {
      el.parentNode.removeChild(el)
    }
  }
}
