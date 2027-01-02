import { Hono, type Context } from 'hono'
import { isDomainError } from '../../../../shared/domain/errors.js'
import { paginationHeaders, parsePageParams } from '../../../../shared/domain/pagination.js'
import { mapDomainError } from '../../../../shared/interfaces/http-error.js'
import { normalizeNoteScopeFilter } from '../../domain/note.js'
import type { NotesUseCases } from '../../application/notes-use-cases.js'

async function handle(c: Context, fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn()
  } catch (err) {
    if (isDomainError(err)) return mapDomainError(c, err)
    throw err
  }
}

export function createNotesRoute(useCases: NotesUseCases): Hono {
  const notesRoute = new Hono()

  notesRoute.get('/', (c) => handle(c, async () => {
    const assetIdRaw = c.req.query('assetId')
    const projectIdRaw = c.req.query('projectId')
    const limitRaw = c.req.query('limit')
    const offsetRaw = c.req.query('offset')
    const scope = normalizeNoteScopeFilter(c.req.query('scope'))
    const emptyPage = () => {
      const { offset } = parsePageParams(limitRaw, offsetRaw)
      const headers = paginationHeaders(0, offset, 0)
      for (const [k, v] of Object.entries(headers)) c.header(k, v)
      return c.json([])
    }
    // 阶段 11 nit 收口：非空非法 assetId（如 ?assetId=abc）保持与基线一致的严谨行为，直接返回空页而非静默放宽返回全部便签
    let assetId: number | undefined
    if (assetIdRaw !== undefined && assetIdRaw !== '') {
      const parsed = Number(assetIdRaw)
      if (!Number.isFinite(parsed)) return emptyPage()
      assetId = parsed
    }
    let projectId: number | undefined
    if (projectIdRaw !== undefined && projectIdRaw !== '') {
      const parsed = Number(projectIdRaw)
      if (!Number.isSafeInteger(parsed) || parsed < 1 || String(parsed) !== projectIdRaw) return emptyPage()
      projectId = parsed
    }

    const page = await useCases.listNotes(
      {
        q: (c.req.query('q') || '').trim(),
        tag: (c.req.query('tag') || '').trim(),
        pinned: c.req.query('pinned'),
        archived: c.req.query('archived') || '0',
        done: c.req.query('done'),
        scope,
        assetId,
        projectId,
      },
      limitRaw,
      offsetRaw,
    )
    const headers = paginationHeaders(page.total, page.offset, page.items.length)
    for (const [k, v] of Object.entries(headers)) c.header(k, v)
    return c.json(page.items)
  }))

  notesRoute.post('/scope-batch', async (c) => {
    const b: unknown = await c.req.json().catch(() => ({}))
    return handle(c, async () => c.json(await useCases.batchUpdateScope(b)))
  })

  notesRoute.get('/:id', (c) => {
    return handle(c, async () => c.json(await useCases.getNote(Number(c.req.param('id')))))
  })

  notesRoute.post('/', async (c) => {
    const b: Record<string, unknown> = await c.req.json().catch(() => ({}))
    return handle(c, async () => c.json(await useCases.createNote(b), 201))
  })

  notesRoute.patch('/:id', async (c) => {
    const b: Record<string, unknown> = await c.req.json().catch(() => ({}))
    return handle(c, async () => c.json(await useCases.updateNote(Number(c.req.param('id')), b)))
  })

  notesRoute.delete('/:id', (c) => handle(c, async () => {
    await useCases.deleteNote(Number(c.req.param('id')), {
      versionRaw: c.req.query('version'),
      confirm: c.req.query('confirm'),
    })
    return c.json({ ok: true })
  }))

  return notesRoute
}
