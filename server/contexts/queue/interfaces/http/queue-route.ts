import { Hono, type Context } from 'hono'
import { body, sameOrigin, type ownerHandler } from '../../../identity/interfaces/http/agent-route.js'
import type { Queue } from '../../application/queue.js'

export function createQueueRoute(queue: Queue, owner: ReturnType<typeof ownerHandler>) {
  const app = new Hono()
  app.use('*', sameOrigin)
  app.get('/:id/attempts', owner(c => queue.listTaskAttempts(c.req.param('id')!)))
  const act = (action: 'release' | 'retry' | 'cancel') => owner(async (c: Context, requestId) => {
    return queue.ownerAction(c.req.param('id')!, action, requestId, await body(c))
  })
  app.post('/:id/attempts/release', act('release'))
  app.post('/:id/attempts/retry', act('retry'))
  app.post('/:id/attempts/cancel', act('cancel'))
  return app
}
