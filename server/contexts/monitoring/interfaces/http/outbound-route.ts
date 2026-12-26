import { Hono } from 'hono'
import { t } from '../../../../i18n.js'
import { redactSecrets } from '../../../../secrets/crypto.js'
import type { OutboundUseCases } from '../../application/outbound-use-cases.js'
import { isJsonContentType } from './monitors-route.js'

export function createOutboundRouteFromUseCases(useCases: OutboundUseCases): Hono {
  const app = new Hono()

  app.get('/', async (c) => {
    try {
      return c.json(await useCases.getOutbound())
    } catch (e: any) {
      return c.json({ error: redactSecrets(e?.message || e) }, 500)
    }
  })

  app.post('/', async (c) => {
    if (!isJsonContentType(c.req.header('content-type'))) {
      return c.json({ error: t('写操作必须用 application/json') }, 415)
    }
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return c.json({ error: t('请求体不是合法 JSON') }, 400)
    }
    try {
      const result = await useCases.updateOutbound(body)
      if (!result.ok) return c.json({ error: result.error }, result.status)
      return c.json(result.data)
    } catch (e: any) {
      return c.json({ error: redactSecrets(e?.message || e) }, 500)
    }
  })

  app.post('/recheck', async (c) => {
    if (!isJsonContentType(c.req.header('content-type'))) {
      return c.json({ error: t('写操作必须用 application/json') }, 415)
    }
    try {
      return c.json(await useCases.recheck())
    } catch (e: any) {
      return c.json({ error: redactSecrets(e?.message || e) }, 500)
    }
  })

  return app
}
