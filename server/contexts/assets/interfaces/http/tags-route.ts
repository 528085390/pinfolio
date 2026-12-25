import { Hono, type Context } from 'hono'
import { isDomainError } from '../../../../shared/domain/errors.js'
import { mapDomainError } from '../../../../shared/interfaces/http-error.js'
import { TagsUseCases } from '../../application/assets-use-cases.js'
import { SqliteTagsRepository } from '../../infrastructure/sqlite-assets-repository.js'

const useCases = new TagsUseCases(new SqliteTagsRepository())

function handle(c: Context, fn: () => Response): Response {
  try {
    return fn()
  } catch (err) {
    if (isDomainError(err)) return mapDomainError(c, err)
    throw err
  }
}

export const tagsRoute = new Hono()

tagsRoute.get('/', (c) => {
  return c.json(useCases.listTags())
})

tagsRoute.post('/', async (c) => {
  const b: Record<string, unknown> = await c.req.json().catch(() => ({}))
  return handle(c, () => c.json(useCases.createTag(b), 201))
})

tagsRoute.patch('/:id', async (c) => {
  const b: Record<string, unknown> = await c.req.json().catch(() => ({}))
  const res = useCases.updateTag(Number(c.req.param('id')), b)
  if (!res.changed) return c.json({ ok: true })
  return c.json(res.tag)
})

tagsRoute.delete('/:id', (c) => {
  useCases.deleteTag(Number(c.req.param('id')))
  return c.json({ ok: true })
})
