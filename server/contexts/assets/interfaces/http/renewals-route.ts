import { Hono } from 'hono'
import { isDomainError } from '../../../../shared/domain/errors.js'
import { mapDomainError } from '../../../../shared/interfaces/http-error.js'
import type { Renewals } from '../../application/renewals.js'

export function createRenewalsRoute(useCases: Renewals) {
  const app = new Hono()
  app.onError((error, c) => {
    if (isDomainError(error)) return mapDomainError(c, error)
    throw error
  })
  app.get('/renewals', async (c) => c.json(await useCases.list(c.req.query())))
  app.get('/assets/:id/renewals', async (c) => c.json(await useCases.history(Number(c.req.param('id')))))
  app.put('/assets/:id/reminder', async (c) => {
    const input = await c.req.json().catch(() => null)
    return c.json(await useCases.reminder(Number(c.req.param('id')), input ?? {}))
  })
  app.post('/assets/:id/renewals', async (c) => {
    const input = await c.req.json().catch(() => null)
    return c.json(await useCases.register(Number(c.req.param('id')), input ?? {}))
  })
  return app
}
