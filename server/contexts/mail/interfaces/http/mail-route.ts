import { Hono, type Context } from 'hono'
import { isDomainError } from '../../../../shared/domain/errors.js'
import { mapDomainError } from '../../../../shared/interfaces/http-error.js'
import type { MailUseCases } from '../../application/mail-use-cases.js'
import { attachmentHeaders } from '../../domain/params.js'

function handle<T>(c: Context, fn: () => T): T | Response {
  try {
    return fn()
  } catch (err) {
    if (isDomainError(err)) return mapDomainError(c, err)
    throw err
  }
}

export function createMailRouteFromUseCases(useCases: MailUseCases): Hono {
  const app = new Hono()

  app.get('/accounts', (c) => {
    return c.json(useCases.listAccountsWithCounts(c.req.query('folder'), c.req.query('counts') === '1'))
  })

  app.post('/accounts', async (c) => {
    const body: any = await c.req.json().catch(() => ({}))
    return handle(c, () => c.json(useCases.createAccount(body), 201))
  })

  app.put('/accounts/:id', async (c) => {
    const id = Number(c.req.param('id'))
    const body: any = await c.req.json().catch(() => ({}))
    return handle(c, () => c.json(useCases.updateAccount(id, body)))
  })

  app.delete('/accounts/:id', (c) => {
    const id = Number(c.req.param('id'))
    return handle(c, () => c.json(useCases.deleteAccount(id)))
  })

  app.post('/accounts/test', async (c) => {
    const body: any = await c.req.json().catch(() => ({}))
    const res = await useCases.testConnection(body)
    if (!res.ok) return c.json({ ok: false, error: res.error }, res.status)
    return c.json(res)
  })

  app.get('/folders', async (c) => {
    const id = Number(c.req.query('account'))
    try {
      const res = await useCases.listFolders(id, c.req.query('fresh') === '1')
      if (!res.ok) return c.json({ error: res.error, folders: [] }, 502)
      return c.json({ folders: res.folders })
    } catch (err) {
      if (isDomainError(err)) return mapDomainError(c, err)
      throw err
    }
  })

  app.get('/messages', async (c) => {
    const res = await useCases.listMessages(c.req.query())
    if (!res.ok) return c.json({ error: res.error }, res.status)
    return c.json(res.data)
  })

  app.get('/message', async (c) => {
    const res = await useCases.getMessage(
      Number(c.req.query('account')),
      c.req.query('folder'),
      c.req.query('uid'),
    )
    if (!res.ok) return c.json({ error: res.error }, res.status)
    return c.json(res.data)
  })

  app.get('/attachment', async (c) => {
    const res = await useCases.getAttachment(Number(c.req.query('account')), c.req.query())
    if (!res.ok) return c.json({ error: res.error }, res.status)
    return c.body(new Uint8Array(res.data), 200, attachmentHeaders(res.meta, res.data.length))
  })

  app.post('/local-read', async (c) => {
    const body: any = await c.req.json().catch(() => ({}))
    return handle(c, () => c.json(useCases.markLocalRead(body)))
  })

  app.delete('/local-read', (c) => {
    return c.json(useCases.clearLocalRead(c.req.query()))
  })

  app.get('/status', (c) => c.json(useCases.getStatus()))

  return app
}
