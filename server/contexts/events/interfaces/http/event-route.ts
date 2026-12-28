import { Hono, type Context } from 'hono'
import type { Events } from '../../application/events.js'
import { body } from '../../../identity/interfaces/http/agent-route.js'

type Owner = (fn: (c: Context, requestId: string) => Promise<unknown>, status?: 200 | 201) => (c: Context) => Promise<Response>

export function createEventRoute(events: Events, owner: Owner) {
  const route = new Hono()
  route.get('/sources', owner(async () => events.sources()))
  route.get('/host-alert-rules', owner(async () => ({ items: await events.listHostAlertRules() })))
  route.post('/host-alert-rules', owner(async c => events.createHostAlertRule(await body(c)), 201))
  route.patch('/host-alert-rules/:id', owner(async c => events.updateHostAlertRule(c.req.param('id')!, await body(c))))
  route.delete('/host-alert-rules/:id', owner(async c => {
    const ok = await events.deleteHostAlertRule(c.req.param('id')!)
    return { ok }
  }))
  route.get('/', owner(async c => events.list(c.req.query())))
  route.get('/:id', owner(async c => events.get(c.req.param('id')!)))
  route.post('/:id/handling', owner(async c => events.handle(c.req.param('id')!, await body(c), 'owner')))
  route.post('/:id/convert-to-task', owner(async (c, requestId) => {
    const res = await events.convertToTask(c.req.param('id')!, await body(c), {
      requestId,
      key: c.req.header('idempotency-key'),
    })
    return res
  }, 201))
  return route
}
