export const COOKIE_NAME = 'pb_session'
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60
export const TOUCH_THROTTLE_MS = 60_000

export type SessionRow = {
  id: string
  ua: string
  ip: string
  createdAt: string
  lastSeenAt: string
  expiresAt: string
}

export type CreatedSession = {
  id: string
  token: string
  expiresAt: string
}

export type ApiTokenRow = {
  id: string
  name: string
  createdAt: string
  lastUsedAt: string | null
}

export type CreatedApiToken = {
  id: string
  name: string
  token: string
}

export function isSessionExpired(expiresAt: string, now = Date.now()): boolean {
  return Date.parse(expiresAt) <= now
}

export function shouldTouchSession(lastSeenAt: string, now = Date.now()): boolean {
  return now - Date.parse(lastSeenAt) >= TOUCH_THROTTLE_MS
}

// 白名单：静态资源不经过这里（挂在 app 上），所以只需要列 /api 下的公开路由。
const PUBLIC_ROUTES: Array<[string, string]> = [
  ['GET', '/api/health'],
  ['GET', '/api/ready'],
  ['POST', '/api/auth/login'],
  ['GET', '/api/auth/state'],
  ['POST', '/api/auth/setup'],
]

export function isPublic(method: string, path: string): boolean {
  if (path.startsWith('/api/push/')) return true
  return PUBLIC_ROUTES.some(([m, p]) => m === method && p === path)
}

// 退出登录不带 body，豁免 JSON Content-Type 校验（踢下线本身无害）。
const NO_BODY_OK: Array<[string, string]> = [['POST', '/api/auth/logout']]

export function isNoBodyExempt(method: string, path: string): boolean {
  return NO_BODY_OK.some(([m, p]) => m === method && p === path)
}

export function parseCookies(header: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of header.split(';')) {
    const i = part.indexOf('=')
    if (i < 0) continue
    const k = part.slice(0, i).trim()
    const v = part.slice(i + 1).trim()
    if (!k) continue
    try { out[k] = decodeURIComponent(v) } catch { out[k] = v }
  }
  return out
}

/**
 * 反代链上的客户端 IP：取 X-Forwarded-For 的**最后一段**。
 *
 * 前面的段是客户端自己带进来的（nginx 的 `$proxy_add_x_forwarded_for` 会把原值追加在最前），
 * 只有最后一段是紧挨着我们的那台反代写进去的，客户端伪造不了。取第一段的话，
 * 攻击者每次换一个 X-Forwarded-For 就是一条新 IP，登录限流等于没有（坑 48）。
 */
export function pickClientIp(xff: string | null | undefined): string | null {
  if (!xff) return null
  const parts = xff.split(',').map((s) => s.trim()).filter(Boolean)
  return parts.length ? parts[parts.length - 1] : null
}
