import { t } from '../../../i18n.js'
import { ValidationError } from '../../../shared/domain/errors.js'

export function unsafeDraft() {
  return new ValidationError(t('请删除原始消息、网址、密钥和令牌，仅保留复盘摘要。'),
    { code: 'unsafe_draft', includeCode: true })
}

// 只接受纯文本摘要，不接受携带监控配置或原始消息的对象。
export function reviewContent(input: unknown): string {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ValidationError(t('请求体不是合法 JSON'))
  if (Object.keys(input).some(key => key !== 'content')) throw unsafeDraft()
  const value = (input as Record<string, unknown>).content
  if (typeof value !== 'string' || !value.trim() || value.length > 4000) {
    throw new ValidationError(t('复盘正文须为 1 至 4000 个字符'), { includeCode: true })
  }
  const text = value.normalize('NFKC').replace(/[\u200b-\u200f\ufeff]/g, '')
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]|\/\/|www\.|(?:https?|ftp|file|data|javascript)\s*:|%[0-9a-f]{2}|\/api\/|[\\<>]/i.test(text)
    || /raw[\s_-]*(?:message|msg)|(?:message|msg)\s*["']?\s*[:=]|原始消息|原始报文|密钥|令牌|口令|密码|私钥|凭据|凭证/i.test(text)
    || /authorization|bearer\b|cookie|password|passwd|passphrase|secret|token|(?:api|private|access)[\s_-]*key|(?:key|pwd)\s*[:=]|pb_push_|\bsk-|\bgh[pousr]_|\bAKIA|[a-z0-9_+/=-]{28}/i.test(text)) {
    throw unsafeDraft()
  }
  return value.trim()
}
