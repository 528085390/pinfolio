import { Hono, type Context } from 'hono'
import { isDomainError } from '../../../../shared/domain/errors.js'
import { mapDomainError } from '../../../../shared/interfaces/http-error.js'
import type { FieldsUseCases } from '../../application/assets-use-cases.js'

async function handle(c: Context, fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn()
  } catch (err) {
    if (isDomainError(err)) return mapDomainError(c, err)
    throw err
  }
}

export function createFieldsRoute(useCases: FieldsUseCases): Hono {
  const fieldsRoute = new Hono()

  fieldsRoute.get('/', async (c) => {
    return c.json(await useCases.listFields())
  })

  fieldsRoute.post('/', async (c) => {
    const b: Record<string, unknown> = await c.req.json().catch(() => ({}))
    return handle(c, async () => c.json(await useCases.createField(b), 201))
  })

  fieldsRoute.patch('/:id', async (c) => {
    const b: Record<string, unknown> = await c.req.json().catch(() => ({}))
    const res = await useCases.updateField(Number(c.req.param('id')), b)
    if (!res.changed) return c.json({ ok: true })
    return c.json(res.field)
  })

  fieldsRoute.delete('/:id', async (c) => {
    await useCases.deleteField(Number(c.req.param('id')))
    return c.json({ ok: true })
  })

  return fieldsRoute
}
