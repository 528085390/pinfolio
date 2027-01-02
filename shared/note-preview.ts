// 便签标题 / 预览的安全口径（前端、服务端、测试共用）。
//
// 设计目标（#635 P2-3）：
// 1. 未命名便签不再拿正文首行当标题，统一显示「无标题」，由界面拼上 #ID；
// 2. 机会式脱敏摘要：链接、令牌、密码键值、私钥等一律先脱敏再截断，供常规预览/选择器/搜索使用；
// 3. 原文只在不含上述特征且已命名的文档里默认展开，其余情况显式点击「查看原文」后才渲染全文。
// 纯函数、零依赖，可同时被浏览器与 Node 服务端导入。

export const NOTE_HEADING_MAX = 120
export const NOTE_SUMMARY_MAX = 72
const MAX_SCAN = 16000

const HEADING_RE = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/
const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})/

const URL_RE = /\b(?:https?|socks5h?|ssh|sftp|ftp|ftps|wss?|postgres(?:ql)?|mysql|redis(?:s)?|mongodb(?:\+srv)?|vless|vmess|trojan|ssr?|hysteria2?|hy2|tuic|amqps?):\/\/[^\s<>"'`）)]+/gi
const PRIVATE_KEY_RE = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g
const TOKEN_RE = /\b(?:pb_|pfa_|pfl_)[A-Za-z0-9_-]{12,}\b/g
const SK_RE = /\bsk-[A-Za-z0-9_-]{16,}\b/g
const GH_RE = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16})\b/g
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g
const AUTH_HEADER_RE = /\b(authorization["']?\s*[:=]\s*["']?)(?:(?:bearer|basic)\s+)?[^\s"']+/gi
const BEARER_RE = /\b(Bearer|Basic)\s+[a-z0-9+/_=.-]+/gi
const KEY_VALUE_RE = /((?:password|passwd|pwd|passphrase|secret|api[_-]?key|access[_-]?key|token|lease[_-]?proof|leaseProof|ssh_private_key|pb_session|signature|credential|sig|auth|cookie|key|密码|口令|密钥|私钥|令牌|凭证|凭据)["']?\s*[=:：]\s*)(?:"[^"]*"|'[^']*'|“[^”]*”|[^\s"',;}&]+)/gi
const ENC_RE = /enc:v\d+:[A-Za-z0-9+/=:-]+/g
const HEX_TOKEN_RE = /\b[0-9a-fA-F]{32,}\b/g
// 纯 base64 风格高熵串（不含 -/_ 分隔符，避免把带连字符的普通标题/编号误判为令牌）。
const MIXED_TOKEN_RE = /\b(?=[A-Za-z0-9+/=]{32,}\b)(?=[A-Za-z0-9+/=]*[a-z])(?=[A-Za-z0-9+/=]*[A-Z])(?=[A-Za-z0-9+/=]*\d)[A-Za-z0-9+/=]{32,}\b/g

export type NotePreviewLabels = {
  privateKey?: string
  link?: string
}

const DEFAULT_PRIVATE_KEY_LABEL = '[已脱敏私钥]'
const DEFAULT_LINK_LABEL = '[链接已脱敏]'

/** 对任意文本做预览级脱敏：链接整体隐藏，常见凭据/长令牌替换为 ***。 */
export function redactPreviewSecrets(input: unknown, labels?: NotePreviewLabels): string {
  let s = String(input ?? '')
  if (!s) return ''
  s = s.slice(0, MAX_SCAN)
  s = s.replace(PRIVATE_KEY_RE, labels?.privateKey ?? DEFAULT_PRIVATE_KEY_LABEL)
  s = s.replace(URL_RE, labels?.link ?? DEFAULT_LINK_LABEL)
  s = s.replace(TOKEN_RE, '***')
  s = s.replace(SK_RE, '***')
  s = s.replace(GH_RE, '***')
  s = s.replace(JWT_RE, '***')
  s = s.replace(ENC_RE, 'enc:***')
  s = s.replace(AUTH_HEADER_RE, '$1***')
  s = s.replace(BEARER_RE, '$1 ***')
  s = s.replace(KEY_VALUE_RE, '$1***')
  s = s.replace(HEX_TOKEN_RE, '***')
  s = s.replace(MIXED_TOKEN_RE, '***')
  return s
}

/** 文本是否含需要默认折叠/脱敏的敏感特征（绝对仍是原文判断，不依赖脱敏后的结果）。 */
export function isSensitiveNoteContent(content: string): boolean {
  const s = String(content ?? '').slice(0, MAX_SCAN)
  if (!s) return false
  const patterns = [URL_RE, PRIVATE_KEY_RE, TOKEN_RE, SK_RE, GH_RE, JWT_RE, AUTH_HEADER_RE, BEARER_RE, KEY_VALUE_RE, ENC_RE, HEX_TOKEN_RE, MIXED_TOKEN_RE]
  for (const re of patterns) {
    re.lastIndex = 0
    if (re.test(s)) return true
  }
  return false
}

function collapse(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim()
}

function truncate(text: string, maxLen: number): string {
  const chars = Array.from(text)
  return chars.length > maxLen ? chars.slice(0, maxLen).join('') + '…' : text
}

/** 只提取首个 Markdown ATX 标题（跳过代码块）；没有标题返回空串，绝不回落到正文首行。 */
export function noteHeading(content: string, maxLen: number = NOTE_HEADING_MAX, labels?: NotePreviewLabels): string {
  if (!content) return ''
  const lines = String(content).replace(/\r\n?/g, '\n').split('\n')
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0
  for (const line of lines) {
    const trimmed = line.trim()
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
    if (inFence) continue
    const match = HEADING_RE.exec(line)
    if (match) {
      const heading = collapse(redactPreviewSecrets(match[1]!, labels))
      if (heading) return truncate(heading, maxLen)
    }
  }
  return ''
}

/** 脱敏摘要：优先正文首个非标题行，正文为空时回落到标题；永远不含未脱敏链接/凭据。 */
export function noteSummary(content: string, maxLen: number = NOTE_SUMMARY_MAX, labels?: NotePreviewLabels): string {
  if (!content) return ''
  const lines = String(content).replace(/\r\n?/g, '\n').split('\n')
  const body: string[] = []
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0
  for (const line of lines) {
    const trimmed = line.trim()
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
    if (!inFence && HEADING_RE.test(line)) continue
    if (trimmed) body.push(trimmed)
  }
  const source = body.length ? body.join(' ') : String(content)
  const redacted = redactPreviewSecrets(source, labels)
  return truncate(collapse(redacted), maxLen)
}

/**
 * 常规预览是否默认折叠为脱敏摘要：
 * - 含敏感特征（秘密链接/令牌/密码等）一律折叠，点击才渲染原文；
 * - 未命名便签默认折叠（摘要仍保留可读的脱敏文字）；带附件的未命名便签保留原有附件预览；
 * - 已命名且无敏感特征的文档默认正常展示。
 */
export function shouldMaskNotePreview(content: string, attachmentCount = 0): boolean {
  if (isSensitiveNoteContent(content)) return true
  if (!noteHeading(content)) return attachmentCount === 0
  return false
}

/** 安全标题（不含 ID）：有 Markdown 标题用标题，否则返回空串由调用方补本地化的「无标题」。 */
export function safeNoteTitle(content: string, labels?: NotePreviewLabels): string {
  return noteHeading(content, NOTE_HEADING_MAX, labels)
}
