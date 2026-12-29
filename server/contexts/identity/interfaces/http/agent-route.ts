import { Hono, type Context } from 'hono'
import { cleanFileName } from '../../../notes/domain/attachments.js'
import { createHash, randomUUID } from 'node:crypto'
import { DomainError, ForbiddenError, PayloadTooLargeError, UnauthorizedError,
  UnsupportedMediaTypeError, ValidationError } from '../../../../shared/domain/errors.js'
import type { AgentAccess } from '../../application/agent-access.js'
import type { IdentityUseCases } from '../../application/identity-use-cases.js'
import type { Action, Row } from '../../domain/agent.js'
import { isHttps, clientIp, COOKIE_NAME, parseCookies } from './auth-middleware.js'

// 在授权之后才读正文。同时限制无 Content-Length 的分块请求。
export async function body(c: Context): Promise<Row> {
  if (c.req.header('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new UnsupportedMediaTypeError()
  }
  try {
    const input = JSON.parse((await bytes(c, 128 * 1024)).toString('utf8'))
    if (input && typeof input === 'object' && !Array.isArray(input)) return input
  } catch (error) {
    if (error instanceof DomainError) throw error
  }
  throw new ValidationError('Expected JSON object')
}

async function bytes(c: Context, limit: number) {
  const reader = c.req.raw.body?.getReader()
  if (!reader) throw new ValidationError('Expected request body')
  const timeout = AbortSignal.timeout(30000)
  const cancel = () => { void reader.cancel().catch(() => {}) }
  timeout.addEventListener('abort', cancel, { once: true })
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (timeout.aborted) throw new DomainError('Read timeout', { code: 'timeout', status: 408 })
      if (part.done) break
      size += part.value.byteLength
      if (size > limit) {
        cancel()
        throw new PayloadTooLargeError('Request too large')
      }
      chunks.push(part.value)
    }
  } finally {
    timeout.removeEventListener('abort', cancel)
  }
  return Buffer.concat(chunks)
}

// 只转发固定子路由和校验后的参数。不转发 Cookie、授权头、noteId 或任意目标路径。
function fileTransport(c: Context, attachments: Hono) {
  return {
    async upload() {
      if (c.req.header('x-pinfolio-upload') !== '1' || c.req.query('noteId') !== undefined) {
        throw new ValidationError('Expected staged binary upload')
      }
      const name = cleanFileName(c.req.query('name') || c.req.header('x-file-name') || '')
      if (!name || /pfa_[\w-]{43}/.test(name)) throw new ValidationError('Invalid file name')
      const data = await bytes(c, 8 * 1024 * 1024)
      if (!data.length) throw new ValidationError('Empty file')
      return { name, digest: createHash('sha256').update(data).digest('hex'), async save() {
        const res = await attachments.request('/?name=' + encodeURIComponent(name), {
          method: 'POST', body: data, headers: { 'x-pinfolio-upload': '1', 'content-length': String(data.length) },
        })
        if (res.status !== 201) throw new DomainError('Upload failed', { code: 'upload_failed', status: res.status })
        return (await res.json() as { id: number }).id
      } }
    },
    async download(id: number) {
      const range = c.req.header('range')
      const res = await attachments.request('/' + id, { headers: range ? { range } : {} })
      if (!res.ok) {
        if (res.status === 416) c.header('Content-Range', res.headers.get('Content-Range') ?? '')
        throw new DomainError('Download failed', { code: 'download_failed', status: res.status })
      }
      res.headers.set('Cache-Control', 'no-store')
      res.headers.set('Content-Disposition', 'attachment; filename="attachment-' + id + '"')
      return { status: res.status, response: res }
    },
  }
}

async function respond(c: Context, fn: (requestId: string) => Promise<unknown>, status: 200 | 201 | 202 = 200) {
  const requestId = c.get('requestId') ?? randomUUID()
  c.header('Cache-Control', 'no-store')
  c.header('X-Request-Id', requestId)
  try {
    const result = await fn(requestId)
    if (result instanceof Response) return result
    return c.json(result as Row, status)
  } catch (error) {
    const { code, message, status } = error instanceof DomainError ? error
      : { code: 'internal', message: 'Request failed', status: 500 }
    const details = error instanceof DomainError && error.details ? error.details : undefined
    return c.json({ error: message, code, message, requestId, ...(details ?? {}) }, status as 400 | 401 | 403 | 404 | 409 | 413 | 415 | 500)
  }
}

export const sameOrigin = async (c: Context, next: () => Promise<void>) => {
  const site = c.req.header('sec-fetch-site')
  const origin = c.req.header('origin')
  const url = new URL(c.req.url)
  if (isHttps(c)) url.protocol = 'https:'
  if ((site && site !== 'same-origin' && site !== 'none') || (origin && origin !== url.origin)) {
    c.header('Cache-Control', 'no-store')
    const { code, message } = new ForbiddenError()
    return c.json({ error: message, code, message, requestId: c.get('requestId') }, 403)
  }
  return next()
}

export function ownerHandler(identity: IdentityUseCases, demo: () => unknown) {
  return (fn: (c: Context, requestId: string) => Promise<unknown>, status: 200 | 201 | 202 = 200) => (c: Context) =>
    respond(c, async requestId => {
      if (c.req.header('authorization') || demo()) throw new ForbiddenError()
      const session = parseCookies(c.req.header('cookie') ?? '')[COOKIE_NAME]
      if (!session || !await identity.resolveAndTouchSession(session, clientIp(c))) throw new UnauthorizedError()
      return fn(c, requestId)
    }, status)
}

export function createAgentRoute(access: AgentAccess, identity: IdentityUseCases, demo: () => unknown, attachments: Hono) {
  const agents = new Hono()
  const run = (action: Action) => (c: Context) => respond(c, requestId => {
    const token = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1] ?? ''
    return access.invoke(token, requestId, action,
      async () => {
        if (c.req.method === 'GET') return c.req.query()
        const data = await body(c)
        return action === 'task_note_undo' ? { ...data, noteId: c.req.param('noteId') } : data
      },
      c.req.param('id'), c.req.header('idempotency-key'), fileTransport(c, attachments))
  }, action === 'task_create' || action === 'task_note_add' || action === 'proposal_create' || action === 'inbox_capture' || action === 'note_create' || action === 'attachment_upload' || action === 'event_sub_create' || action === 'event_convert_task' ? 201 : 200)

  agents.get('/agent/capabilities', run('capabilities'))
  agents.post('/agent/search', run('search'))
  agents.get('/agent/notes', run('search'))
  agents.get('/agent/notes/:id', run('note_get'))
  agents.get('/agent/attachments/:id', run('attachment_download'))
  agents.post('/agent/attachments', run('attachment_upload'))
  agents.get('/agent/tasks', run('task_list'))
  agents.get('/agent/queue/available', run('queue_available'))
  agents.post('/agent/queue/claim', run('queue_claim'))
  agents.get('/agent/queue/attempts/:id', run('queue_attempt_get'))
  agents.post('/agent/queue/attempts/:id/heartbeat', run('queue_heartbeat'))
  agents.post('/agent/queue/attempts/:id/fail', run('queue_fail'))
  agents.post('/agent/queue/attempts/:id/submit', run('queue_submit'))
  agents.get('/agent/tasks/:id', run('task_get'))
  agents.post('/agent/tasks', run('task_create'))
  agents.patch('/agent/tasks/:id', run('task_update'))
  agents.post('/agent/tasks/:id/submit', run('task_submit'))
  agents.post('/agent/tasks/:id/notes', run('task_note_add'))
  agents.post('/agent/tasks/:id/notes/:noteId/undo', run('task_note_undo'))
  agents.get('/agent/relations', run('relation_list'))
  agents.get('/agent/projects', run('project_list'))
  agents.get('/agent/projects/:id', run('project_get'))
  agents.post('/agent/proposals', run('proposal_create'))
  agents.get('/agent/events', run('event_list'))
  agents.get('/agent/events/:id', run('event_get'))
  agents.post('/agent/events/:id/tasks', run('event_convert_task'))
  agents.post('/agent/subscriptions', run('event_sub_create'))
  agents.get('/agent/subscriptions', run('event_sub_list'))
  agents.patch('/agent/subscriptions/:id', run('event_sub_update'))
  agents.delete('/agent/subscriptions/:id', run('event_sub_delete'))
  agents.post('/agent/subscriptions/:id/reset', run('event_sub_reset'))
  agents.get('/agent/subscriptions/:id/events', run('event_sub_pull'))
  agents.post('/agent/subscriptions/:id/ack', run('event_sub_ack'))
  agents.post('/agent/inbox', run('inbox_capture'))
  agents.get('/agent/inbox', run('inbox_list'))
  agents.get('/agent/inbox/:id', run('inbox_get'))
  agents.get('/agent/operation', run('operation'))
  agents.post('/agent/notes', run('note_create'))
  agents.patch('/agent/notes/:id', run('note_update'))
  agents.get('/agent/assets/expiring', run('asset_expiring'))
  agents.get('/agent/monitors/status', run('monitor_status'))
  agents.get('/agent/services', run('service_list'))
  agents.all('/agent/*', run('denied'))

  // pfa_ 不进入旧鉴权，哪怕同时带了管理会话或请求公开路由。
  agents.use('*', (c, next) => /^Bearer\s+pfa_/i.test(c.req.header('authorization') ?? '') ? run('denied')(c) : next())
  const admin = ownerHandler(identity, demo)
  agents.post('/auth/agents', admin(async c => access.issue(await body(c)), 201))
  agents.get('/auth/agents', admin(c => access.list(c.req.query(), false)))
  agents.get('/auth/agents/audit', admin(c => access.list(c.req.query(), true)))
  agents.post('/auth/agents/:id/revoke', admin(async c => {
    await body(c)
    return access.revoke(c.req.param('id')!)
  }))
  agents.patch('/auth/agents/:id', admin(async c => {
    return access.update(c.req.param('id')!, await body(c))
  }))
  return agents
}
