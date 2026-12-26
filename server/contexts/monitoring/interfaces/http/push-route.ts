import { Hono, type Context } from 'hono'
import type { MonitorsUseCases } from '../../application/monitoring-use-cases.js'
import { PUSH_MAX_BODY_BYTES, PUSH_MIN_INTERVAL_MS, isPushTokenWellFormed } from '../../domain/push.js'

export interface PushRouteClockOptions {
  now?: () => number
  minIntervalMs?: number
}

export function createPushRouteFromUseCases(
  useCases: MonitorsUseCases,
  options: PushRouteClockOptions = {},
): Hono {
  const now = options.now ?? (() => Date.now())
  const minIntervalMs = options.minIntervalMs ?? PUSH_MIN_INTERVAL_MS
  const app = new Hono()

  const pushHandler = async (c: Context) => {
    const token = String(c.req.param('token') || '').trim()
    // 阶段 12 Low 修补：在读取/缓冲请求体之前先执行格式校验与令牌预检，非法令牌立即 404 拒绝
    if (!isPushTokenWellFormed(token)) {
      return c.json({ ok: false, msg: 'Monitor not found' }, 404)
    }
    const precheck = await useCases.findPushMonitorByToken(token)
    if (!precheck) {
      return c.json({ ok: false, msg: 'Monitor not found' }, 404)
    }

    let msgParam: unknown
    let statusParam: unknown
    let pingParam: unknown
    let rawText: string | undefined

    if (c.req.method === 'POST') {
      const declared = Number(c.req.header('content-length') ?? 0)
      if (Number.isFinite(declared) && declared > PUSH_MAX_BODY_BYTES) {
        return c.json({ ok: false, msg: 'Message too long' }, 413)
      }
      const ct = (c.req.header('content-type') || '').toLowerCase()
      if (ct.includes('application/json')) {
        try {
          const body = await c.req.json()
          if (body && typeof body === 'object') {
            msgParam = (body as any).msg !== undefined ? (body as any).msg : (body as any).message
            statusParam = (body as any).status
            pingParam = (body as any).ping
          }
        } catch {
          return c.json({ ok: false, msg: 'Invalid JSON body' }, 400)
        }
      } else {
        rawText = await c.req.text().catch(() => '')
      }
    }
    if (msgParam === undefined) msgParam = c.req.query('msg')
    if (statusParam === undefined) statusParam = c.req.query('status')
    if (pingParam === undefined) pingParam = c.req.query('ping')

    const result = await useCases.recordPushHeartbeat({
      token,
      msg: msgParam,
      status: statusParam,
      ping: pingParam,
      rawText,
      nowMs: now(),
      minIntervalMs,
    })
    return c.json({ ok: result.ok, msg: result.msg }, result.httpStatus)
  }

  app.get('/:token', pushHandler)
  app.post('/:token', pushHandler)

  return app
}
