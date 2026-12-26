import { Hono, type Context } from 'hono'
import { t } from '../../../../i18n.js'
import { isDomainError } from '../../../../shared/domain/errors.js'
import { mapDomainError } from '../../../../shared/interfaces/http-error.js'
import type { MonitorsUseCases } from '../../application/monitoring-use-cases.js'

export function isJsonContentType(ct?: string | null): boolean {
  if (!ct) return false
  return ct.toLowerCase().includes('application/json')
}

export function kumaErrorStatus(e: any): 404 | 502 {
  const msg = String(e?.message || '')
  if (e?.code === 'notfound' || /not found|Cannot read properties of null|不存在|没找到/i.test(msg)) return 404
  return 502
}

async function handle<T>(c: Context, fn: () => Promise<T> | T): Promise<T | Response> {
  try {
    return await fn()
  } catch (err) {
    if (isDomainError(err)) return mapDomainError(c, err)
    throw err
  }
}

export function createMonitorsRouteFromUseCases(useCases: MonitorsUseCases): Hono {
  const app = new Hono()

  async function write(c: Context, action: (body: Record<string, unknown>) => Promise<unknown>, status: 200 | 201 = 200) {
    if (!isJsonContentType(c.req.header('content-type'))) return c.json({ error: t('写操作必须用 application/json') }, 415)
    const body = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json({ error: t('请求体不是合法 JSON') }, 400)
    c.header('Cache-Control', 'no-store')
    return handle(c, async () => c.json(await action(body), status))
  }

  app.post('/preview', c => write(c, body => useCases.preview(body)))
  app.post('/', c => write(c, body => useCases.createMonitor(body), 201))
  app.put('/:id/watch', c => write(c, body => useCases.setWatch(Number(c.req.param('id')), body)))

  app.get('/', async (c) => {
    try {
      return c.json(await useCases.listMonitorsPayload())
    } catch (e: any) {
      return c.json({ error: t('读取观测项失败：{msg}', { msg: 'Database unavailable' }) }, 500)
    }
  })

  app.get('/meta', (c) => {
    return c.json({
      configured: true,
      flavor: 'fork',
      url: 'http://127.0.0.1:7788',
    })
  })

  app.get('/:id', async (c) => {
    const id = Number(c.req.param('id'))
    return handle(c, async () => c.json(await useCases.getMonitorDetail(id)))
  })

  app.patch('/:id', async (c) => {
    const id = Number(c.req.param('id'))
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: t('观测项 id 不合法') }, 400)
    }
    if (!isJsonContentType(c.req.header('content-type'))) {
      return c.json({ error: t('写操作必须用 application/json') }, 415)
    }

    let body: Record<string, unknown>
    try {
      body = (await c.req.json()) as Record<string, unknown>
    } catch {
      return c.json({ error: t('请求体不是合法 JSON') }, 400)
    }
    if (!body || typeof body !== 'object') {
      return c.json({ error: t('请求体不是合法 JSON') }, 400)
    }

    return handle(c, async () => c.json(await useCases.patchMonitor(id, body)))
  })

  app.post('/:id/pause', async (c) => {
    const id = Number(c.req.param('id'))
    const ct = c.req.header('content-type')
    if (ct && !isJsonContentType(ct)) {
      return c.json({ error: t('写操作必须用 application/json') }, 415)
    }
    return handle(c, async () => c.json(await useCases.pauseMonitor(id)))
  })

  app.post('/:id/resume', async (c) => {
    const id = Number(c.req.param('id'))
    const ct = c.req.header('content-type')
    if (ct && !isJsonContentType(ct)) {
      return c.json({ error: t('写操作必须用 application/json') }, 415)
    }
    return handle(c, async () => c.json(await useCases.resumeMonitor(id)))
  })

  app.delete('/:id', async (c) => {
    const id = Number(c.req.param('id'))
    const ct = c.req.header('content-type')
    if (ct && !isJsonContentType(ct)) {
      return c.json({ error: t('写操作必须用 application/json') }, 415)
    }
    const confirm = String(c.req.query('confirm') || '').trim()
    return handle(c, async () => c.json(await useCases.deleteMonitor(id, confirm)))
  })

  const rotate = async (c: Context) => {
    c.header('Cache-Control', 'no-store')
    const id = Number(c.req.param('id'))
    const ct = c.req.header('content-type')
    if (ct && !isJsonContentType(ct)) {
      return c.json({ error: t('写操作必须用 application/json') }, 415)
    }
    return handle(c, async () => c.json(await useCases.rotatePushToken(id)))
  }
  app.post('/:id/push-token', rotate)
  app.post('/:id/rotate-token', rotate)

  const checkHandler = async (c: Context) => {
    const id = Number(c.req.param('id'))
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: t('观测项 id 不合法') }, 400)
    }
    const ct = c.req.header('content-type')
    if (ct && !isJsonContentType(ct)) {
      return c.json({ error: t('写操作必须用 application/json') }, 415)
    }
    try {
      return c.json(await useCases.checkMonitor(id))
    } catch (err) {
      if (isDomainError(err)) return mapDomainError(c, err)
      throw err
    }
  }

  app.post('/:id/check', checkHandler)
  app.post('/:id/beat', checkHandler)

  return app
}
