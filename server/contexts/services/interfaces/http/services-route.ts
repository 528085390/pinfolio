import { Hono, type Context } from 'hono'
import { t } from '../../../../i18n.js'
import { isDomainError } from '../../../../shared/domain/errors.js'
import { mapDomainError } from '../../../../shared/interfaces/http-error.js'
import { numericImpactId } from '../../domain/impact.js'
import type { QueryImpact } from '../../application/impact.js'
import type { ServicesUseCases } from '../../application/services-use-cases.js'

function isJsonContentType(ct?: string | null): boolean {
  if (!ct) return false
  return ct.toLowerCase().includes('application/json')
}

async function handle<T>(c: Context, fn: () => Promise<T>): Promise<Response> {
  try {
    return c.json(await fn())
  } catch (err) {
    if (isDomainError(err)) return mapDomainError(c, err, { includeCode: true })
    throw err
  }
}

async function bodyOf(c: Context): Promise<Record<string, unknown> | null> {
  if (!isJsonContentType(c.req.header('content-type'))) return null
  const body: any = await c.req.json().catch(() => ({}))
  return body && typeof body === 'object' && !Array.isArray(body) ? body : {}
}

function confirmed(c: Context, id: string): boolean {
  const confirm = (c.req.query('confirm') || '').trim().toLowerCase()
  return !!confirm && confirm === id.trim().toLowerCase()
}

function param(c: Context, name: string): string {
  const raw = c.req.param(name) || ''
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

export function createServicesRoute(useCases: ServicesUseCases, impact?: QueryImpact): Hono {
  const servicesRoute = new Hono()

  servicesRoute.get('/', async (c) => c.json(await useCases.getLedger()))

  if (impact) {
    servicesRoute.get('/impact', async (c) => {
      const kind = c.req.query('kind')
      const rawId = c.req.query('id') ?? ''
      const id = rawId.trim()
      if ((kind === 'monitor' || kind === 'asset') && numericImpactId(rawId) === undefined) {
        return c.json({ error: 'invalid_impact_query' }, 400)
      }
      if (!id || (kind !== 'host' && kind !== 'service' && kind !== 'monitor' && kind !== 'asset')) {
        return c.json({ error: 'invalid_impact_query' }, 400)
      }
      return c.json(await impact.execute({ kind, id }))
    })
  }

  servicesRoute.post('/servers', async (c) => {
    const body = await bodyOf(c)
    if (!body) return c.json({ error: t('需要 application/json') }, 415)
    return handle(c, () => useCases.addServer(body, body.monitorNames))
  })

  servicesRoute.patch('/servers/:id', async (c) => {
    const body = await bodyOf(c)
    if (!body) return c.json({ error: t('需要 application/json') }, 415)
    return handle(c, () => useCases.patchServer(param(c, 'id'), body, body.monitorNames))
  })

  servicesRoute.delete('/servers/:id', async (c) => {
    const id = param(c, 'id')
    if (!confirmed(c, id)) return c.json({ error: t('要手输服务器 id（{id}）确认删除', { id }) }, 400)
    return handle(c, () => useCases.removeServer(id))
  })

  servicesRoute.post('/catalog', async (c) => {
    const body = await bodyOf(c)
    if (!body) return c.json({ error: t('需要 application/json') }, 415)
    return handle(c, () => useCases.addService(body))
  })

  servicesRoute.patch('/catalog/:id', async (c) => {
    const body = await bodyOf(c)
    if (!body) return c.json({ error: t('需要 application/json') }, 415)
    return handle(c, () => useCases.patchService(param(c, 'id'), body))
  })

  servicesRoute.delete('/catalog/:id', async (c) => {
    const id = param(c, 'id')
    if (!confirmed(c, id)) return c.json({ error: t('要手输服务 id（{id}）确认删除', { id }) }, 400)
    return handle(c, () => useCases.removeService(id))
  })

  servicesRoute.post('/deploys', async (c) => {
    const body = await bodyOf(c)
    if (!body) return c.json({ error: t('需要 application/json') }, 415)
    return handle(c, () => useCases.addDeploy(body, body.monitorNames))
  })

  servicesRoute.patch('/deploys/:key', async (c) => {
    const body = await bodyOf(c)
    if (!body) return c.json({ error: t('需要 application/json') }, 415)
    return handle(c, () => useCases.patchDeploy(param(c, 'key'), body, body.monitorNames))
  })

  servicesRoute.delete('/deploys/:key', async (c) => {
    const key = param(c, 'key')
    if (!confirmed(c, key)) return c.json({ error: t('要手输部署（{key}）确认删除', { key }) }, 400)
    return handle(c, () => useCases.removeDeploy(key))
  })

  return servicesRoute
}
