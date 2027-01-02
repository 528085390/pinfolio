import { Hono, type Context } from 'hono'
import { body, sameOrigin, type ownerHandler } from '../../../identity/interfaces/http/agent-route.js'
import type { Tasks } from '../../application/tasks.js'
import type { Action } from '../../domain/task.js'

export function createTaskRoute(tasks: Tasks, owner: ReturnType<typeof ownerHandler>) {
  const app = new Hono()
  app.use('*', sameOrigin)
  app.get('/', owner(c => tasks.list(c.req.query())))
  app.get('/candidates', owner(c => tasks.candidates(c.req.query())))
  app.get('/workflow-complete', owner(() => tasks.workflowComplete()))
  app.get('/:id', owner(c => tasks.get(c.req.param('id')!)))
  const write = (action: Action) => owner(async (c: Context, requestId) => {
    const input = action === 'remove_dependency'
      ? { ...(c.req.header('content-type') ? await body(c) : c.req.query()), dependsOnTaskId: c.req.param('depId') }
      : action === 'note_undo'
        ? { ...(await body(c)), noteId: c.req.param('noteId') }
        : await body(c)
    return (await tasks.write(action, input, { requestId }, c.req.param('id'), c.req.header('idempotency-key'))).result
  }, action === 'create' || action === 'note_add' ? 201 : 200)
  app.post('/', write('create'))
  app.patch('/:id', write('update'))
  app.post('/:id/submit', write('submit'))
  app.post('/:id/approve', write('approve'))
  app.post('/:id/reject', write('reject'))
  app.post('/:id/cancel', write('cancel'))
  app.post('/:id/reopen', write('reopen'))
  app.post('/:id/dependencies', write('add_dependency'))
  app.delete('/:id/dependencies/:depId', write('remove_dependency'))
  app.post('/:id/notes', write('note_add'))
  app.post('/:id/notes/:noteId/undo', write('note_undo'))
  return app
}
