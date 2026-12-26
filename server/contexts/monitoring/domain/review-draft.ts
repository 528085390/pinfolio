import { t } from '../../../i18n.js'
import { ValidationError } from '../../../shared/domain/errors.js'

export function unsafeDraft() {
  return new ValidationError(t('请删除原始消息、网址、密钥和令牌，仅保留复盘摘要。'),
    { code: 'unsafe_draft', includeCode: true })
}

// 先移除不可见字符，避免组合字符被隔开。正文保留段落，比对时再折叠空白。
function normalized(value: string) {
  return value.replace(/\p{Default_Ignorable_Code_Point}/gu, '').normalize('NFKC').trim()
}

function comparable(value: string) {
  return normalized(value).replace(/\s+/gu, ' ').toLowerCase()
}

// 只索引草稿，扫描留存消息时不累计原文。忽略纯分隔线、时间戳等低信息量片段。
function* fragments(text: string) {
  for (let i = 0; i + 12 <= text.length; i++) {
    const part = text.slice(i, i + 12)
    if (part.replace(/[^\p{L}\p{N}]/gu, '').length >= 8 && /\p{L}/u.test(part)) yield part
  }
  // 带数字和分隔符的独立标识符，例如 worker-7。
  for (const match of text.matchAll(/\b[a-z][a-z0-9_-]{7,}\b/g)) {
    if (/[-_]/.test(match[0]) && /\d/.test(match[0])) yield match[0]
  }
  for (const match of text.matchAll(/\p{Script=Han}{6,}/gu)) {
    for (let i = 0; i + 6 <= match[0].length; i++) yield match[0].slice(i, i + 6)
  }
}

export function heartbeatGuard(content: string) {
  const draft = comparable(content)
  const checkReverse = (draft.length >= 8 && /\p{L}/u.test(draft)) || /\p{Script=Han}{4}/u.test(draft)
  const excerpts = new Set(fragments(draft))
  return (message: string) => {
    const msg = comparable(message)
    if (!msg) return
    if (draft === msg || (msg.length >= 4 && draft.includes(msg))) throw unsafeDraft()
    // 反向匹配要求草稿具有足够内容，允许普通短词和状态码。
    if (checkReverse && msg.includes(draft)) throw unsafeDraft()
    if (excerpts.size) {
      for (const part of fragments(msg)) if (excerpts.has(part)) throw unsafeDraft()
    }
  }
}

function containsAddress(text: string) {
  // 常见无斜杠的协议、裸域名、IP，以及内网单标签主机路径。避免把日期和版本号当网址。
  return /\/\/|www\.|\b(?:https?|ftps?|file|data|javascript|mailto|ssh|sftp|tel|sms|urn|wss?|ldap|git|redis|postgres(?:ql)?|socks5h?)\s*:/i.test(text)
    || /\b[a-z][a-z0-9+.-]{1,31}:[^\s\d]/i.test(text)
    || /\b[a-z0-9][a-z0-9-]{0,62}\.(?:[a-z]{2,63}|xn--[a-z0-9-]+)\b/i.test(text)
    || /\b(?:\d{1,3}\.){3}\d{1,3}\b|\[[a-f0-9:]*:[a-f0-9:]+\]/i.test(text)
    || /\b[a-z][\w-]{1,62}(?::\d{1,5})?\/[\w.?%#-]/i.test(text)
}

// 只接受纯文本摘要，不接受携带监控配置或原始消息的对象。
export function reviewContent(input: unknown): string {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ValidationError(t('请求体不是合法 JSON'))
  if (Object.keys(input).some(key => key !== 'content')) throw unsafeDraft()
  const value = (input as Record<string, unknown>).content
  const text = typeof value === 'string' && value.length <= 4000 ? normalized(value) : ''
  if (!text || text.length > 4000) {
    throw new ValidationError(t('复盘正文须为 1 至 4000 个字符'), { includeCode: true })
  }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]|%[0-9a-f]{2}|\/api\/|\\|<[a-z/!?]/i.test(text) || containsAddress(text)
    || /raw[\s_-]*(?:message|msg)|(?:message|msg)\s*["']?\s*[:=]|原始消息|原始报文|密钥|令牌|口令|密码|私钥|凭据|凭证/i.test(text)
    || /authorization|bearer\b|cookie|password|passwd|passphrase|secret|token|(?:api|private|access)[\s_-]*key|(?:key|pwd)\s*[:=]|pb_push_|\bsk-|\bgh[pousr]_|\bAKIA|[a-z0-9_+/=-]{28}/i.test(text)) {
    throw unsafeDraft()
  }
  return text
}
