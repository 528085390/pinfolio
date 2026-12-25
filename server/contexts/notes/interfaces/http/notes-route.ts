import { Hono, type Context } from 'hono'
import { isDomainError } from '../../../../shared/domain/errors.js'
import { paginationHeaders } from '../../../../shared/domain/pagination.js'
import { mapDomainError } from '../../../../shared/interfaces/http-error.js'
import { NotesUseCases } from '../../application/notes-use-cases.js'
import { SqliteNotesRepository } from '../../infrastructure/sqlite-notes-repository.js'

const useCases = new NotesUseCases(new SqliteNotesRepository())

function handle(c: Context, fn: () => Response): Response {
  try {
    return fn()
  } catch (err) {
    if (isDomainError(err)) return mapDomainError(c, err)
    throw err
  }
}

export const notesRoute = new Hono()

notesRoute.get('/', (c) => {
  const assetIdRaw = c.req.query('assetId')
  const page = useCases.listNotes(
    {
      q: (c.req.query('q') || '').trim(),
      tag: (c.req.query('tag') || '').trim(),
      pinned: c.req.query('pinned'),
      archived: c.req.query('archived') || '0',
      done: c.req.query('done'),
      assetId: assetIdRaw ? Number(assetIdRaw) : undefined,
    },
    c.req.query('limit'),
    c.req.query('offset'),
  )
  const headers = paginationHeaders(page.total, page.offset, page.items.length)
  for (const [k, v] of Object.entries(headers)) c.header(k, v)
  return c.json(page.items)
})

notesRoute.get('/:id', (c) => {
  return handle(c, () => c.json(useCases.getNote(Number(c.req.param('id')))))
})

notesRoute.post('/', async (c) => {
  const b: Record<string, unknown> = await c.req.json().catch(() => ({}))
  return handle(c, () => c.json(useCases.createNote(b), 201))
})

notesRoute.patch('/:id', async (c) => {
  const b: Record<string, unknown> = await c.req.json().catch(() => ({}))
  return handle(c, () => c.json(useCases.updateNote(Number(c.req.param('id')), b)))
})

notesRoute.delete('/:id', async (c) => {
  await useCases.deleteNote(Number(c.req.param('id')))
  return c.json({ ok: true })
})
