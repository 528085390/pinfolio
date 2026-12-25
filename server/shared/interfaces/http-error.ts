import type { Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { redactSecrets } from '../../secrets/crypto.js'
import { isDomainError, type DomainError } from '../domain/errors.js'

/**
 * 将 DomainError 映射为统一 HTTP 响应，保留原有 JSON 契约与自定义响应头（如 Retry-After）。
 */
export function mapDomainError(
  c: Context,
  err: DomainError,
  opts: { includeCode?: boolean } = {},
): Response {
  if (err.headers) {
    for (const [k, v] of Object.entries(err.headers)) c.header(k, v)
  }
  const safeMsg = redactSecrets(err.message)
  const payload = (opts.includeCode ?? err.includeCode)
    ? { error: safeMsg, code: err.code }
    : { error: safeMsg }
  return c.json(payload, err.status as ContentfulStatusCode)
}

/**
 * 供 Hono `app.onError` 统一调用：
 * - DomainError：映射为对应 HTTP 状态码与脱敏文案，不打印 4xx 噪声栈；
 * - 未知异常：沿用既有逻辑记录脱敏错误日志并返回 500。
 */
export function handleAppError(err: unknown, c: Context): Response {
  if (isDomainError(err)) {
    return mapDomainError(c, err)
  }
  const message = err instanceof Error ? err.message : err
  const safeMsg = redactSecrets(message)
  console.error('[api error]', safeMsg)
  return c.json({ error: safeMsg }, 500)
}
