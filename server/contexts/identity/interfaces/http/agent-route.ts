import { Hono, type Context } from 'hono'
import { randomUUID } from 'node:crypto'
import { DomainError, ForbiddenError, PayloadTooLargeError, UnauthorizedError,
  UnsupportedMediaTypeError, ValidationError } from '../../../../shared/domain/errors.js'
import type { AgentAccess } from '../../application/agent-access.js'
import type { IdentityUseCases } from '../../application/identity-use-cases.js'
import type { Action, Row } from '../../domain/agent.js'
import { clientIp, COOKIE_NAME, parseCookies } from './auth-middleware.js'

// 在授权之后才读正文。同时限制无 Content-Length 的分块请求。
async function body(c: Context): Promise<Row> {
  if (c.req.header('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new UnsupportedMediaTypeError()
  }
  const reader = c.req.raw.body?.getReader()
  if (!reader) throw new ValidationError('Expected JSON object')
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const part = await reader.read()
    if (part.done) break
    size += part.value.byteLength
    if (size > 128 * 1024) {
      await reader.cancel()
      throw new PayloadTooLargeError('Request too large')
    }
    chunks.push(part.value)
  }
  try {
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (input && typeof input === 'object' && !Array.isArray(input)) return input
  } catch { /* 不转发含原文的解析错误 */ }
  throw new ValidationError('Expected JSON object')
}

async function respond(c: Context, fn: (requestId: string) => Promise<unknown>, status: 200 | 201 = 200) {
  const requestId = c.get('requestId') ?? randomUUID()
  c.header('Cache-Control', 'no-store')
  c.header('X-Request-Id', requestId)
  try {
    return c.json(await fn(requestId) as Row, status)
  } catch (error) {
    const { code, message, status } = error instanceof DomainError ? error
      : { code: 'internal', message: 'Request failed', status: 500 }
    return c.json({ error: message, code, message, requestId }, status as 400 | 401 | 403 | 404 | 409 | 413 | 415 | 500)
  }
}

export function createAgentRoute(access: AgentAccess, identity: IdentityUseCases, demo: () => unknown) {
  const agents = new Hono()
  const run = (action: Action) => (c: Context) => respond(c, requestId => {
    const token = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1] ?? ''
    return access.invoke(token, requestId, action,
      () => c.req.method === 'GET' ? Promise.resolve(c.req.query()) : body(c),
      c.req.param('id'), c.req.header('idempotency-key'))
  }, action === 'note_create' ? 201 : 200)

  agents.get('/agent/capabilities', run('capabilities'))
  agents.post('/agent/search', run('search'))
  agents.post('/agent/notes', run('note_create'))
  agents.patch('/agent/notes/:id', run('note_update'))
  agents.get('/agent/assets/expiring', run('asset_expiring'))
  agents.get('/agent/monitors/status', run('monitor_status'))
  agents.get('/agent/services', run('service_list'))
  agents.all('/agent/*', run('denied'))

  // pfa_ 不进入旧鉴权，哪怕同时带了管理会话或请求公开路由。
  agents.use('*', (c, next) => /^Bearer\s+pfa_/i.test(c.req.header('authorization') ?? '') ? run('denied')(c) : next())
  const admin = (fn: (c: Context) => Promise<unknown>, status: 200 | 201 = 200) => (c: Context) =>
    respond(c, async () => {
      if (c.req.header('authorization') || demo()) throw new ForbiddenError()
      const session = parseCookies(c.req.header('cookie') ?? '')[COOKIE_NAME]
      if (!session || !await identity.resolveAndTouchSession(session, clientIp(c))) throw new UnauthorizedError()
      return fn(c)
    }, status)

  agents.post('/auth/agents', admin(async c => access.issue(await body(c)), 201))
  agents.get('/auth/agents', admin(c => access.list(c.req.query(), false)))
  agents.get('/auth/agents/audit', admin(c => access.list(c.req.query(), true)))
  agents.post('/auth/agents/:id/revoke', admin(async c => {
    await body(c)
    return access.revoke(c.req.param('id')!)
  }))
  return agents
}
