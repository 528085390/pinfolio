import { Hono } from 'hono'
import { sameOrigin, type ownerHandler } from '../../../identity/interfaces/http/agent-route.js'
import type { Relations } from '../../application/relations.js'

export function createRelationRoute(relations: Relations, owner: ReturnType<typeof ownerHandler>) {
  const app = new Hono()
  app.use('*', sameOrigin)
  app.get('/', owner(c => relations.list(c.req.query())))
  return app
}
