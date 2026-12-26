import { Hono, type Context } from 'hono'
import { isDomainError } from '../../../../shared/domain/errors.js'
import { paginationHeaders } from '../../../../shared/domain/pagination.js'
import { mapDomainError } from '../../../../shared/interfaces/http-error.js'
import type { AssetsUseCases } from '../../application/assets-use-cases.js'

async function handle(c: Context, fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn()
  } catch (err) {
    if (isDomainError(err)) return mapDomainError(c, err)
    throw err
  }
}

export function createAssetsRoute(useCases: AssetsUseCases): Hono {
  const assetsRoute = new Hono()

  assetsRoute.get('/', async (c) => {
    const page = await useCases.listAssets(
      {
        q: (c.req.query('q') || '').trim(),
        kind: (c.req.query('kind') || '').trim(),
        status: (c.req.query('status') || '').trim(),
        tag: (c.req.query('tag') || '').trim(),
      },
      c.req.query('limit'),
      c.req.query('offset'),
    )
    const headers = paginationHeaders(page.total, page.offset, page.items.length)
    for (const [k, v] of Object.entries(headers)) c.header(k, v)
    return c.json(page.items)
  })

  assetsRoute.get('/:id', async (c) => {
    return handle(c, async () => c.json(await useCases.getAssetDetail(Number(c.req.param('id')))))
  })

  assetsRoute.post('/', async (c) => {
    const b: Record<string, unknown> = await c.req.json().catch(() => ({}))
    return handle(c, async () => c.json(await useCases.createAsset(b), 201))
  })

  assetsRoute.patch('/:id', async (c) => {
    const b: Record<string, unknown> = await c.req.json().catch(() => ({}))
    return handle(c, async () => c.json(await useCases.updateAsset(Number(c.req.param('id')), b)))
  })

  assetsRoute.delete('/:id', async (c) => {
    await useCases.deleteAsset(Number(c.req.param('id')))
    return c.json({ ok: true })
  })

  return assetsRoute
}
