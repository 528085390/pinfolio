import { randomUUID } from 'node:crypto'
import type { MiddlewareHandler } from 'hono'
import { isSafeRequestId, logger as defaultLogger, type Logger } from '../infrastructure/logger.js'

const QUIET_PATHS = new Set(['/api/health', '/api/ready', '/health', '/ready'])

export interface HttpLoggerOptions {
  readonly logger?: Logger
}

export function createHttpLoggerMiddleware(opts: HttpLoggerOptions = {}): MiddlewareHandler {
  const log = (opts.logger ?? defaultLogger).child('http')
  return async (c, next) => {
    const push = c.req.path.startsWith('/api/push/')
    const agent = /^\/api\/(?:agent|auth\/agents)(?:\/|$)/.test(c.req.path) ||
      /^Bearer\s+pfa_/i.test(c.req.header('authorization') ?? '')
    const inbox = /^\/api\/inbox(?:\/|$)/.test(c.req.path)
    const incoming = push || inbox || agent ? undefined : c.req.header('x-request-id')?.trim()
    const requestId = isSafeRequestId(incoming) ? incoming : randomUUID()
    c.set('requestId', requestId)
    const started = Date.now()
    c.header('X-Request-Id', requestId)
    try {
      await next()
    } finally {
      const durationMs = Date.now() - started
      const path = push ? '/api/push/:token' : agent ? '/api/agent' : inbox ? '/api/inbox' : c.req.path
      const status = c.res.status
      const fields = {
        requestId,
        method: c.req.method,
        path,
        status,
        durationMs,
        result: status >= 500 ? 'error' : status >= 400 ? 'warn' : 'ok',
      }
      if (QUIET_PATHS.has(path) && status < 400) {
        log.debug('http.request', fields)
      } else if (status >= 500) {
        log.error('http.request', fields)
      } else if (status >= 400) {
        log.warn('http.request', fields)
      } else {
        log.info('http.request', fields)
      }
    }
  }
}
