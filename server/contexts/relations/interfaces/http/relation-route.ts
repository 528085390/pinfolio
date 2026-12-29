import { Hono } from 'hono'
import { body, sameOrigin, type ownerHandler } from '../../../identity/interfaces/http/agent-route.js'
import type { Relations } from '../../application/relations.js'

export function createRelationRoute(relations: Relations, owner: ReturnType<typeof ownerHandler>) {
  const app = new Hono()
  app.use('*', sameOrigin)
  app.get('/', owner(c => relations.list(c.req.query())))
  app.get('/candidates', owner(c => relations.candidates(c.req.query())))
  app.post('/', owner(async c => relations.add(await body(c), c.req.header('Idempotency-Key')), 201))
  app.delete('/:id', owner(async c => relations.remove(c.req.param('id')!,
    c.req.query('version') ?? (await body(c)).version, c.req.header('Idempotency-Key'))))
  return app
}
