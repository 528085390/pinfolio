import { Hono } from 'hono'
import { body, sameOrigin, type ownerHandler } from '../../../identity/interfaces/http/agent-route.js'
import type { Projects } from '../../application/projects.js'

export function createProjectRoute(projects: Projects, owner: ReturnType<typeof ownerHandler>) {
  const app = new Hono()
  app.use('*', sameOrigin)

  app.get('/', owner(c => projects.list(c.req.query())))
  app.post('/', owner(async c => projects.create(await body(c)), 201))
  app.get('/:id', owner(c => projects.get(c.req.param('id')!, c.req.query())))
  app.patch('/:id', owner(async c => projects.update(c.req.param('id')!, await body(c))))
  app.post('/:id/archive', owner(async c => projects.archive(c.req.param('id')!, await body(c))))
  app.post('/:id/restore', owner(async c => projects.restore(c.req.param('id')!, await body(c))))
  app.post('/:id/notes', owner(async (c, requestId) => projects.createNote(
    c.req.param('id')!, await body(c), c.req.header('idempotency-key'), requestId), 201))
  app.post('/:id/links', owner(async c => projects.addLink(c.req.param('id')!, await body(c)), 201))
  app.delete('/:id/links/:linkId', owner(c => projects.removeLink(c.req.param('id')!, c.req.param('linkId')!)))
  app.delete('/:id/links', owner(c => projects.removeLink(c.req.param('id')!, undefined, c.req.query())))
  app.get('/:id/candidates', owner(c => projects.candidates(c.req.param('id')!, c.req.query())))
  app.get('/:id/suggestions', owner(c => projects.suggest(c.req.param('id')!, c.req.query())))

  return app
}
