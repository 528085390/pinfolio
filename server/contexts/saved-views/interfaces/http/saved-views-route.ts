import { Hono } from 'hono'
import { body, sameOrigin, type ownerHandler } from '../../../identity/interfaces/http/agent-route.js'
import type { SavedViewsService } from '../../application/saved-views.js'

export function createSavedViewsRoute(
  service: SavedViewsService,
  owner: ReturnType<typeof ownerHandler>,
) {
  const app = new Hono()
  app.use('*', sameOrigin)
  app.get('/', owner((c) => service.listViews(c.req.query('resourceKind'))))
  app.post('/preview', owner(async (c) => service.preview(await body(c))))
  app.post('/', owner(async (c) => service.createView(await body(c)), 201))
  app.get('/:id/results', owner((c) => service.queryResults(c.req.param('id'), c.req.query())))
  app.post('/:id/move', owner(async (c) => service.moveView(c.req.param('id'), await body(c))))
  app.post('/:id/duplicate', owner(async (c) => {
    const raw = c.req.header('content-type')?.includes('application/json') ? await body(c) : {}
    return service.duplicateView(c.req.param('id'), raw)
  }, 201))
  app.get('/:id', owner((c) => service.getView(c.req.param('id'))))
  app.patch('/:id', owner(async (c) => service.updateView(c.req.param('id'), await body(c))))
  app.delete('/:id', owner(async (c) => {
    const version = c.req.query('version') ?? (await body(c)).version
    return service.deleteView(c.req.param('id'), version)
  }))
  return app
}

export function createDashboardLayoutRoute(
  service: SavedViewsService,
  owner: ReturnType<typeof ownerHandler>,
) {
  const app = new Hono()
  app.use('*', sameOrigin)
  app.get('/layout', owner(() => service.getDashboardLayout()))
  app.put('/layout', owner(async (c) => service.putDashboardLayout(await body(c))))
  return app
}
