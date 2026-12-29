import { Hono, type Context } from 'hono'
import type { Automation } from '../../application/automation.js'
import { body } from '../../../identity/interfaces/http/agent-route.js'

type Owner = (fn: (c: Context, requestId: string) => Promise<unknown>, status?: 200 | 201) => (c: Context) => Promise<Response>

export function createAutomationRoute(rules: Automation, owner: Owner) {
  const route = new Hono()
  const id = (c: Context) => c.req.param('id')!
  const save = (change: 'create' | 'edit' | 'enable' | 'disable') => owner(async (c, requestId) =>
    rules.save(change, id(c), await body(c), requestId, c.req.header('idempotency-key')), change === 'create' ? 201 : 200)
  route.get('/', owner(async () => rules.list()))
  route.post('/', save('create'))
  route.get('/:id', owner(async c => rules.get(id(c))))
  route.patch('/:id', save('edit'))
  route.post('/:id/enable', save('enable'))
  route.post('/:id/disable', save('disable'))
  route.post('/:id/preview', owner(async c => rules.preview(id(c), await body(c))))
  return route
}
