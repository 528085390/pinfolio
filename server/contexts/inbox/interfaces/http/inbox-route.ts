import { Hono } from 'hono'
import { sameOrigin, body, type ownerHandler } from '../../../identity/interfaces/http/agent-route.js'
import type { Inbox } from '../../application/inbox.js'

export function createInboxRoute(inbox: Inbox, owner: ReturnType<typeof ownerHandler>) {
  const app = new Hono()
  app.use('*', sameOrigin)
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
