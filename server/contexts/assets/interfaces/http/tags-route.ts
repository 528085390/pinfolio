import { Hono, type Context } from 'hono'
import { isDomainError } from '../../../../shared/domain/errors.js'
import { mapDomainError } from '../../../../shared/interfaces/http-error.js'
import type { TagsUseCases } from '../../application/assets-use-cases.js'

async function handle(c: Context, fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn()
  } catch (err) {
    if (isDomainError(err)) return mapDomainError(c, err)
    throw err
  }
}

export function createTagsRoute(useCases: TagsUseCases): Hono {
  const tagsRoute = new Hono()

  tagsRoute.get('/', async (c) => {
    return c.json(await useCases.listTags())
  })

  tagsRoute.post('/', async (c) => {
    const b: Record<string, unknown> = await c.req.json().catch(() => ({}))
    return handle(c, async () => c.json(await useCases.createTag(b), 201))
  })

  tagsRoute.patch('/:id', async (c) => {
    const b: Record<string, unknown> = await c.req.json().catch(() => ({}))
    const res = await useCases.updateTag(Number(c.req.param('id')), b)
    if (!res.changed) return c.json({ ok: true })
    return c.json(res.tag)
  })

  tagsRoute.delete('/:id', async (c) => {
    await useCases.deleteTag(Number(c.req.param('id')))
    return c.json({ ok: true })
  })

  return tagsRoute
}
