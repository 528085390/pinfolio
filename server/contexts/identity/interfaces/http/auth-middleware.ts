import type { Context, MiddlewareHandler, Next } from 'hono'
import type { IdentityUseCases } from '../../application/identity-use-cases.js'
import { COOKIE_NAME, isNoBodyExempt, isPublic, parseCookies, pickClientIp } from '../../domain/session.js'

export { COOKIE_NAME, isPublic, parseCookies, pickClientIp }

export function createAuthMiddleware(identity: IdentityUseCases): MiddlewareHandler {
  return async function authMiddleware(c: Context, next: Next) {
    const method = c.req.method
    const path = c.req.path
    if (isPublic(method, path)) return next()

    const bearer = c.req.header('authorization') ?? ''
    if (bearer.toLowerCase().startsWith('bearer ')) {
      const token = bearer.slice(7)
      if (await identity.resolveBearerToken(token)) {
        c.set('authKind', 'token')
        return next()
      }
      return c.json({ error: 'unauthorized' }, 401)
    }

    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      const hasBody = Number(c.req.header('content-length') ?? 0) > 0 || Boolean(c.req.header('transfer-encoding'))
      const ct = (c.req.header('content-type') ?? '').toLowerCase()
      const exempt = isNoBodyExempt(method, path)
      const binaryUpload =
        method === 'POST' && path === '/api/attachments' && (c.req.header('x-pinfolio-upload') ?? '') === '1'
      if (hasBody && !exempt && !binaryUpload && !ct.includes('application/json')) {
        return c.json({ error: 'unsupported media type' }, 415)
      }
    }

    const token = parseCookies(c.req.header('cookie') ?? '')[COOKIE_NAME]
    const session = token ? await identity.resolveAndTouchSession(token, clientIp(c)) : null
    if (!session) return c.json({ error: 'unauthorized' }, 401)

    c.set('sessionId', session.id)
    return next()
  }
}

export function clientIp(c: Context): string {
  if (process.env.TRUST_PROXY === '1') {
    const ip = pickClientIp(c.req.header('x-forwarded-for'))
    if (ip) return ip
  }
  const incoming = (c.env as any)?.incoming
  return incoming?.socket?.remoteAddress ?? 'unknown'
}

export function isHttps(c: Context): boolean {
  if (process.env.TRUST_PROXY === '1') {
    if ((c.req.header('x-forwarded-proto') ?? '').toLowerCase() === 'https') return true
  }
  try { return new URL(c.req.url).protocol === 'https:' } catch { return false }
}
