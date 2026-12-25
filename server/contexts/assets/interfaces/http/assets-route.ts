import { Hono, type Context } from 'hono'
import { isDomainError } from '../../../../shared/domain/errors.js'
import { paginationHeaders } from '../../../../shared/domain/pagination.js'
import { mapDomainError } from '../../../../shared/interfaces/http-error.js'
import { AssetsUseCases } from '../../application/assets-use-cases.js'
import { SqliteAssetsRepository } from '../../infrastructure/sqlite-assets-repository.js'

const useCases = new AssetsUseCases(new SqliteAssetsRepository())

function handle(c: Context, fn: () => Response): Response {
  try {
    return fn()
  } catch (err) {
    if (isDomainError(err)) return mapDomainError(c, err)
    throw err
  }
}

export const assetsRoute = new Hono()

assetsRoute.get('/', (c) => {
  const page = useCases.listAssets(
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

assetsRoute.get('/:id', (c) => {
  return handle(c, () => c.json(useCases.getAssetDetail(Number(c.req.param('id')))))
})

assetsRoute.post('/', async (c) => {
  const b: Record<string, unknown> = await c.req.json().catch(() => ({}))
  return handle(c, () => c.json(useCases.createAsset(b), 201))
})

assetsRoute.patch('/:id', async (c) => {
  const b: Record<string, unknown> = await c.req.json().catch(() => ({}))
  return handle(c, () => c.json(useCases.updateAsset(Number(c.req.param('id')), b)))
})

assetsRoute.delete('/:id', (c) => {
  useCases.deleteAsset(Number(c.req.param('id')))
  return c.json({ ok: true })
})
