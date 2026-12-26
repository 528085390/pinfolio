import { Hono } from 'hono'
import { t } from '../../../../i18n.js'
import type { HostsUseCases } from '../../application/hosts-use-cases.js'

function isJsonContentType(ct?: string | null): boolean {
  if (!ct) return false
  return ct.toLowerCase().includes('application/json')
}

export function createHostsRouteFromUseCases(useCases: HostsUseCases): Hono {
  const app = new Hono()

  app.get('/', async (c) => {
    const res = await useCases.listHosts()
    if (!res.ok) return c.json({ error: res.error, hosts: res.hosts }, res.status)
    return c.json(res.data)
  })

  app.post('/refresh', async (c) => {
    if (!isJsonContentType(c.req.header('content-type'))) return c.json({ error: t('需要 application/json') }, 415)
    return c.json(await useCases.refreshHosts())
  })

  app.post('/', async (c) => {
    if (!isJsonContentType(c.req.header('content-type'))) return c.json({ error: t('需要 application/json') }, 415)
    const body: any = await c.req.json().catch(() => ({}))
    const res = await useCases.createHost(body)
    if (!res.ok) return c.json({ error: res.error }, res.status)
    return c.json(res.data)
  })

  app.get('/:id/onboard', async (c) => {
    const res = await useCases.getOnboardInfo(c.req.param('id'), new URL(c.req.url).origin)
    if (!res.ok) return c.json({ error: res.error }, res.status)
    return c.json(res.data)
  })

  app.patch('/:id', async (c) => {
    if (!isJsonContentType(c.req.header('content-type'))) return c.json({ error: t('需要 application/json') }, 415)
    const body: any = await c.req.json().catch(() => ({}))
    const res = await useCases.patchHost(c.req.param('id'), body)
    if (!res.ok) return c.json({ error: res.error }, res.status)
    return c.json(res.data)
  })

  app.delete('/:id', async (c) => {
    const res = await useCases.deleteHost(
      c.req.param('id'),
      c.req.query('confirm') || '',
      c.req.query('purge') === '1',
    )
    if (!res.ok) return c.json({ error: res.error }, res.status)
    return c.json(res.data)
  })

  return app
}
