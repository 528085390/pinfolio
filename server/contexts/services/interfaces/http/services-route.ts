import { Hono, type Context } from 'hono'
import { t } from '../../../../i18n.js'
import { isDomainError, ValidationError } from '../../../../shared/domain/errors.js'
import { mapDomainError } from '../../../../shared/interfaces/http-error.js'
import { numericImpactId } from '../../domain/impact.js'
import type { ServicesSaveOptions } from '../../domain/model.js'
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

function saveOptsOf(body?: Record<string, unknown> | null, queryVal?: string | null): ServicesSaveOptions | undefined {
  const raw = body?.expectedVersion !== undefined ? body.expectedVersion : (queryVal ?? undefined)
  if (raw === undefined || raw === null || raw === '') return undefined
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim())
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new ValidationError(t('expectedVersion 必须是非负整数'), { code: 'invalid', includeCode: true })
  }
  return { expectedVersion: n }
}

export function createServicesRoute(useCases: ServicesUseCases, impact?: QueryImpact): Hono {
  const servicesRoute = new Hono()

  servicesRoute.get('/', async (c) => c.json(await useCases.getLedger()))

  servicesRoute.get('/export', async (c) => {
    const json = await useCases.exportLedgerJson()
    return new Response(json, {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': 'attachment; filename="services.json"',
      },
    })
  })

  servicesRoute.post('/import', async (c) => {
    if (!isJsonContentType(c.req.header('content-type'))) {
      return c.json({ error: t('需要 application/json') }, 415)
    }
    const raw = await c.req.text()
    return handle(c, () => useCases.importLedgerJson(raw, saveOptsOf(null, c.req.query('expectedVersion'))))
  })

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
    return handle(c, () => useCases.addServer(body, body.monitorNames, saveOptsOf(body, c.req.query('expectedVersion'))))
  })

  servicesRoute.patch('/servers/:id', async (c) => {
    const body = await bodyOf(c)
    if (!body) return c.json({ error: t('需要 application/json') }, 415)
    return handle(c, () => useCases.patchServer(param(c, 'id'), body, body.monitorNames, saveOptsOf(body, c.req.query('expectedVersion'))))
  })

  servicesRoute.delete('/servers/:id', async (c) => {
    const id = param(c, 'id')
    if (!confirmed(c, id)) return c.json({ error: t('要手输服务器 id（{id}）确认删除', { id }) }, 400)
    return handle(c, () => useCases.removeServer(id, saveOptsOf(null, c.req.query('expectedVersion'))))
  })

  servicesRoute.post('/catalog', async (c) => {
    const body = await bodyOf(c)
    if (!body) return c.json({ error: t('需要 application/json') }, 415)
    return handle(c, () => useCases.addService(body, saveOptsOf(body, c.req.query('expectedVersion'))))
  })

  servicesRoute.patch('/catalog/:id', async (c) => {
    const body = await bodyOf(c)
    if (!body) return c.json({ error: t('需要 application/json') }, 415)
    return handle(c, () => useCases.patchService(param(c, 'id'), body, saveOptsOf(body, c.req.query('expectedVersion'))))
  })

  servicesRoute.delete('/catalog/:id', async (c) => {
    const id = param(c, 'id')
    if (!confirmed(c, id)) return c.json({ error: t('要手输服务 id（{id}）确认删除', { id }) }, 400)
    return handle(c, () => useCases.removeService(id, saveOptsOf(null, c.req.query('expectedVersion'))))
  })

  servicesRoute.post('/deploys', async (c) => {
    const body = await bodyOf(c)
    if (!body) return c.json({ error: t('需要 application/json') }, 415)
    return handle(c, () => useCases.addDeploy(body, body.monitorNames, saveOptsOf(body, c.req.query('expectedVersion'))))
  })

  servicesRoute.patch('/deploys/:key', async (c) => {
    const body = await bodyOf(c)
    if (!body) return c.json({ error: t('需要 application/json') }, 415)
    return handle(c, () => useCases.patchDeploy(param(c, 'key'), body, body.monitorNames, saveOptsOf(body, c.req.query('expectedVersion'))))
  })

  servicesRoute.delete('/deploys/:key', async (c) => {
    const key = param(c, 'key')
    if (!confirmed(c, key)) return c.json({ error: t('要手输部署（{key}）确认删除', { key }) }, 400)
    return handle(c, () => useCases.removeDeploy(key, saveOptsOf(null, c.req.query('expectedVersion'))))
  })

  return servicesRoute
}
