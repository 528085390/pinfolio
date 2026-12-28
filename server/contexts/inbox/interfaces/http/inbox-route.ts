import { ForbiddenError } from '../../../../shared/domain/errors.js'
import { isHttps } from '../../../identity/interfaces/http/auth-middleware.js'
import { Hono, type Context } from 'hono'
import { body, type ownerHandler } from '../../../identity/interfaces/http/agent-route.js'
import type { Inbox } from '../../application/inbox.js'

export function createInboxRoute(inbox: Inbox, owner: ReturnType<typeof ownerHandler>) {
  const app = new Hono()
  app.use('*', async (c: Context, next) => {
    const site = c.req.header('sec-fetch-site')
    const origin = c.req.header('origin')
    const url = new URL(c.req.url)
    if (isHttps(c)) url.protocol = 'https:'
    if ((site && site !== 'same-origin' && site !== 'none') || (origin && origin !== url.origin)) {
      c.header('Cache-Control', 'no-store')
      const { code, message } = new ForbiddenError()
      return c.json({ error: message, code, message, requestId: c.get('requestId') }, 403)
    }
    return next()
  })
  app.get('/', owner(c => inbox.list(c.req.query())))
  app.get('/:id', owner(c => inbox.get(c.req.param('id')!)))
  app.post('/', owner(async (c, requestId) =>
    (await inbox.capture(await body(c), { requestId }, c.req.header('idempotency-key'))).result, 201))
  app.patch('/:id', owner(async (c, requestId) =>
    inbox.update(c.req.param('id')!, await body(c), requestId, false, c.req.header('idempotency-key'))))
  app.post('/:id/convert', owner(async (c, requestId) =>
    inbox.update(c.req.param('id')!, await body(c), requestId, true, c.req.header('idempotency-key'))))
  return app
}
