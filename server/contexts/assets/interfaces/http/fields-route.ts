import { Hono, type Context } from 'hono'
import { isDomainError } from '../../../../shared/domain/errors.js'
import { mapDomainError } from '../../../../shared/interfaces/http-error.js'
import { FieldsUseCases } from '../../application/assets-use-cases.js'
import { SqliteFieldsRepository } from '../../infrastructure/sqlite-assets-repository.js'

const useCases = new FieldsUseCases(new SqliteFieldsRepository())

function handle(c: Context, fn: () => Response): Response {
  try {
    return fn()
  } catch (err) {
    if (isDomainError(err)) return mapDomainError(c, err)
    throw err
  }
}

export const fieldsRoute = new Hono()

fieldsRoute.get('/', (c) => {
  return c.json(useCases.listFields())
})

fieldsRoute.post('/', async (c) => {
  const b: Record<string, unknown> = await c.req.json().catch(() => ({}))
  return handle(c, () => c.json(useCases.createField(b), 201))
})

fieldsRoute.patch('/:id', async (c) => {
  const b: Record<string, unknown> = await c.req.json().catch(() => ({}))
  const res = useCases.updateField(Number(c.req.param('id')), b)
  if (!res.changed) return c.json({ ok: true })
  return c.json(res.field)
})

fieldsRoute.delete('/:id', (c) => {
  useCases.deleteField(Number(c.req.param('id')))
  return c.json({ ok: true })
})
