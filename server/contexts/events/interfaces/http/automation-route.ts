import { Hono, type Context } from 'hono'
import type { Automation } from '../../application/automation.js'
import { body, sameOrigin } from '../../../identity/interfaces/http/agent-route.js'

type Owner = (fn: (c: Context, requestId: string) => Promise<unknown>, status?: 200 | 201) => (c: Context) => Promise<Response>

export function createAutomationRoute(rules: Automation, owner: Owner) {
  const route = new Hono()
  route.use('*', sameOrigin)
  const id = (c: Context) => c.req.param('id')!
  const runId = (c: Context) => c.req.param('runId')!
  const save = (change: 'create' | 'edit' | 'enable' | 'disable') => owner(async (c, requestId) =>
    rules.save(change, id(c), await body(c), requestId, c.req.header('idempotency-key')), change === 'create' ? 201 : 200)
  route.get('/', owner(async () => rules.list()))
  route.get('/options', owner(async () => rules.options()))
  route.post('/', save('create'))
  route.get('/:id', owner(async c => rules.get(id(c))))
  route.patch('/:id', save('edit'))
  route.post('/:id/enable', save('enable'))
  route.post('/:id/disable', save('disable'))
  route.post('/:id/preview', owner(async c => rules.preview(id(c), await body(c))))
  route.post('/:id/replay', owner(async (c, requestId) => rules.replay(id(c), await body(c), requestId)))
  route.get('/:id/runs', owner(async c => rules.runs(id(c), c.req.query())))
  route.post('/:id/runs/:runId/retry', owner(async (c, requestId) => rules.retryRun(id(c), runId(c), requestId)))
  route.post('/:id/runs/:runId/cancel', owner(async (c, requestId) => rules.cancelRun(id(c), runId(c), requestId)))
  return route
}
