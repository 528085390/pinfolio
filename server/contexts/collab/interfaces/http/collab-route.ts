import { Hono } from 'hono'
import { body, sameOrigin, type ownerHandler } from '../../../identity/interfaces/http/agent-route.js'
import type { Collab } from '../../application/collab.js'

export function createCollabRoute(collab: Collab, owner: ReturnType<typeof ownerHandler>) {
  const app = new Hono()
  app.use('*', sameOrigin)

  app.get('/overview', owner(() => collab.overview()))
  app.get('/activities', owner(c => collab.activities(c.req.query())))
  app.get('/audit', owner(c => collab.audit(c.req.query())))
  app.get('/proposals', owner(c => collab.listProposals(c.req.query())))
  app.post('/proposals/:id/acknowledge', owner(async c => collab.acknowledgeProposal(c.req.param('id')!, await body(c))))
  app.post('/proposals/:id/dismiss', owner(async c => collab.dismissProposal(c.req.param('id')!, await body(c))))

  return app
}
