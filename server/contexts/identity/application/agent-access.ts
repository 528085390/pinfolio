import { ConflictError, DomainError, ForbiddenError, NotFoundError, UnauthorizedError, ValidationError } from '../../../shared/domain/errors.js'
import { hashToken, newSessionToken, receiptHash } from '../domain/tokens.js'
import { authorize, grant, positive, type Action, type AgentStore, type Audit, type Row, type Scope } from '../domain/agent.js'

const required: Record<Exclude<Action, 'capabilities' | 'denied' | 'operation' | 'proposal_create'>, Scope> = {
  note_get: 'notes:read', attachment_download: 'notes:read', attachment_upload: 'notes:write',
  task_create: 'tasks:write', task_update: 'tasks:write', task_submit: 'tasks:write',
  task_note_add: 'tasks:write', task_note_undo: 'tasks:write',
  task_list: 'tasks:read', task_get: 'tasks:read',
  queue_available: 'queue:claim', queue_claim: 'queue:claim', queue_attempt_get: 'tasks:read',
  queue_heartbeat: 'queue:report', queue_fail: 'queue:report', queue_submit: 'queue:report',
  relation_list: 'relations:read',
  project_list: 'projects:read', project_get: 'projects:read',
  event_list: 'events:read', event_get: 'events:read', event_convert_task: 'events:read',
  event_sub_create: 'events:read', event_sub_list: 'events:read', event_sub_update: 'events:read',
  event_sub_delete: 'events:read', event_sub_reset: 'events:read', event_sub_pull: 'events:read',
  event_sub_ack: 'events:ack',
  inbox_capture: 'inbox:write', inbox_list: 'inbox:read', inbox_get: 'inbox:read',
  search: 'notes:read', note_create: 'notes:write', note_update: 'notes:write',
  asset_expiring: 'assets:read', monitor_status: 'monitors:read', service_list: 'services:read',
}

function pagination(input: Row, service = false) {
  const limit = positive(input.limit ?? 20)
  const cursor = input.cursor
  if (limit > 50 || (cursor !== undefined && (typeof cursor !== 'string' || !cursor || cursor.length > 256 || cursor.includes('\0')))) {
    throw new ValidationError('Invalid page')
  }
  if (!service && cursor !== undefined) positive(cursor)
  return { limit, cursor }
}

function page(items: Row[], limit: number) {
  return { items: items.slice(0, limit), nextCursor: items.length > limit ? String(items[limit - 1].id) : null }
}

interface TaskPort {
  list(input: Row, agentId: number): Promise<unknown>
  get(target: string, agentId: number): Promise<unknown>
  write(action: 'create' | 'update' | 'submit' | 'note_add' | 'note_undo', input: Row, actor: Audit, target: string | undefined,
    key: string | undefined, token: string): Promise<{ result: { id: number }; replayed: boolean }>
}

interface ProjectPort {
  list(input: Row, agentId: number): Promise<unknown>
  get(id: string, input: Row, agentId: number): Promise<unknown>
}

interface CollabPort {
  createProposal(input: Row, actor: { agentId?: number; requestId: string }): Promise<unknown>
}

interface EventsPort {
  list(input: Row, agentId?: number): Promise<unknown>
  get(id: string, agentId?: number): Promise<unknown>
  convertToTask(id: string, input: Row, actor: { agentId?: number; requestId: string; key?: string; token?: string }): Promise<{ task: { id: number }; link: Row; deduplicated: boolean; replayed: boolean }>
  createSubscription(agentId: number, input: Row): Promise<unknown>
  listSubscriptions(agentId: number): Promise<unknown>
  updateSubscription(agentId: number, id: string, input: Row): Promise<unknown>
  deleteSubscription(agentId: number, id: string): Promise<unknown>
  resetSubscription(agentId: number, id: string, input: Row): Promise<unknown>
  pullSubscription(agentId: number, id: string, input: Row): Promise<unknown>
  ackSubscription(agentId: number, id: string, input: Row): Promise<unknown>
}

interface QueuePort {
  available(agentId: number, input: Row): Promise<unknown>
  getAttempt(attemptId: string, agentId: number): Promise<unknown>
  claim(agentId: number, requestId: string, input: Row, key: string | undefined, token: string): Promise<{ result: Row; replayed: boolean }>
  heartbeat(agentId: number, attemptId: string, requestId: string, input: Row, key: string | undefined, token: string): Promise<{ result: Row; replayed: boolean }>
  fail(agentId: number, attemptId: string, requestId: string, input: Row, key: string | undefined, token: string): Promise<{ result: Row; replayed: boolean }>
  submit(agentId: number, attemptId: string, requestId: string, input: Row, key: string | undefined, token: string): Promise<{ result: Row; replayed: boolean }>
  lookupReceipt(agentId: number, keyHash: string): Promise<Row | undefined>
}

interface InboxPort {
  list(input: Row, agentId: number): Promise<unknown>
  get(itemId: string, agentId: number): Promise<unknown>
  capture(input: Row, actor: Audit, key: string | undefined, token: string): Promise<{ result: { id: number }; replayed: boolean }>
}

export class AgentAccess {
  private uploads = new Set<string>()
  constructor(
    private store: AgentStore,
    private inbox?: InboxPort,
    private tasks?: TaskPort,
    private projects?: ProjectPort,
    private collab?: CollabPort,
    private events?: EventsPort,
    private relations?: { list(input: Row, agentId: number): Promise<unknown> },
    private queue?: QueuePort,
  ) {}

  async issue(body: Row) {
    const input = grant(body)
    const token = 'pfa_' + newSessionToken()
    const id = await this.store.issue(input, hashToken(token))
    return { id, token }
  }

  async list(input: Row, audit: boolean) {
    const p = pagination(input)
    const id = input.agentId === undefined ? undefined : positive(input.agentId)
    const result = page(await this.store.list(p, audit, id), p.limit)
    if (!audit && (input.includeMeta === '1' || input.includeMeta === 'true') && this.store.resolveMeta) {
      return { ...result, meta: await this.store.resolveMeta(result.items) }
    }
    return result
  }

  async revoke(id: string) {
    if (!await this.store.revoke(positive(id))) throw new NotFoundError('Unknown agent')
    return { ok: true }
  }

  async update(id: string, body: Row) {
    const agentId = positive(id)
    const allowed = ['scopes', 'noteIds', 'taskIds', 'projectIds']
    if (!Object.keys(body).length || Object.keys(body).some(k => !allowed.includes(k))) {
      throw new ValidationError('Invalid update')
    }
    const existingList = await this.store.list({ limit: 1 }, false, agentId)
    const existing = existingList[0]
    if (!existing) throw new NotFoundError('Unknown agent')
    const merged = grant({
      name: String(existing.name),
      description: String(existing.description ?? ''),
      expiresAt: new Date(Math.max(Number(existing.expiresAt), Date.now() + 86_400_000)).toISOString(),
      scopes: body.scopes ?? existing.scopes,
      noteIds: body.noteIds ?? existing.noteIds,
      taskIds: body.taskIds ?? existing.taskIds,
      projectIds: body.projectIds ?? existing.projectIds,
    })
    if (!this.store.update) throw new ForbiddenError()
    await this.store.update(agentId, {
      scopes: merged.scopes,
      noteIds: merged.noteIds,
      taskIds: merged.taskIds,
      projectIds: merged.projectIds,
    })
    return { ok: true, id: agentId }
  }

  async invoke(token: string, requestId: string, action: Action, input: () => Promise<Row>, id?: string, key?: string,
    files?: {
      upload(): Promise<{ name: string; digest: string; save(): Promise<number> }>
      download(id: number): Promise<{ status: number; response: unknown }>
    }) {
    if (!/^pfa_[\w-]{43}$/.test(token)) throw new UnauthorizedError()
    const agent = await this.store.identify(hashToken(token))
    if (!agent) throw new UnauthorizedError()
    const call: Audit = { agentId: agent.id, action, requestId }
    let status = 500
    let recorded = false
    try {
      if (id !== undefined) call.resourceId = positive(id)
      authorize(agent, action === 'denied' || action === 'capabilities' || action === 'operation' || action === 'proposal_create' ? undefined : required[action])
      if (action === 'denied') throw new ForbiddenError()
      if (action === 'capabilities') {
        status = 200
        return {
          scopes: agent.scopes,
          noteIds: agent.noteIds,
          ...(agent.scopes.includes('tasks:read') ? { taskIds: agent.taskIds } : {}),
          ...(agent.scopes.includes('projects:read') ? { projectIds: agent.projectIds } : {}),
        }
      }
      if (action === 'event_list' || action === 'event_get' || action === 'event_convert_task' ||
        action === 'event_sub_create' || action === 'event_sub_list' || action === 'event_sub_update' ||
        action === 'event_sub_delete' || action === 'event_sub_reset' || action === 'event_sub_pull' ||
        action === 'event_sub_ack') {
        if (!this.events) throw new ForbiddenError()
        if (action === 'event_list') {
          const result = await this.events.list(await input(), agent.id)
          status = 200
          return result
        }
        if (action === 'event_get') {
          const result = await this.events.get(id!, agent.id)
          status = 200
          return result
        }
        if (action === 'event_convert_task') {
          authorize(agent, 'tasks:write')
          const saved = await this.events.convertToTask(id!, await input(), {
            agentId: agent.id,
            requestId,
            key,
            token,
          })
          recorded = !saved.replayed && !saved.deduplicated
          call.resourceId = saved.task.id
          status = saved.deduplicated ? 200 : 201
          return saved
        }
        if (action === 'event_sub_create') {
          const result = await this.events.createSubscription(agent.id, await input())
          status = 201
          return result
        }
        if (action === 'event_sub_list') {
          const result = await this.events.listSubscriptions(agent.id)
          status = 200
          return result
        }
        if (action === 'event_sub_update') {
          const result = await this.events.updateSubscription(agent.id, id!, await input())
          status = 200
          return result
        }
        if (action === 'event_sub_delete') {
          await this.events.deleteSubscription(agent.id, id!)
          status = 200
          return { ok: true }
        }
        if (action === 'event_sub_reset') {
          const result = await this.events.resetSubscription(agent.id, id!, await input())
          status = 200
          return result
        }
        if (action === 'event_sub_pull') {
          const result = await this.events.pullSubscription(agent.id, id!, await input())
          status = 200
          return result
        }
        const result = await this.events.ackSubscription(agent.id, id!, await input())
        status = 200
        return result
      }
      if (action === 'relation_list') {
        if (!this.relations) throw new ForbiddenError()
        const result = await this.relations.list(await input(), agent.id)
        status = 200
        return result
      }
      if (action === 'project_list' || action === 'project_get') {
        if (!this.projects) throw new ForbiddenError()
        const result = action === 'project_get'
          ? await this.projects.get(id!, await input(), agent.id)
          : await this.projects.list(await input(), agent.id)
        status = 200
        return result
      }
      if (action === 'proposal_create') {
        if (!this.collab) throw new ForbiddenError()
        if (!agent.scopes.some(s => s === 'tasks:read' || s === 'projects:read' || s === 'notes:read')) {
          throw new ForbiddenError()
        }
        const created = await this.collab.createProposal(await input(), { agentId: agent.id, requestId })
        recorded = true
        call.resourceId = positive((created as Row).id)
        status = 201
        return created
      }
      if (action === 'queue_available' || action === 'queue_claim' || action === 'queue_attempt_get' ||
        action === 'queue_heartbeat' || action === 'queue_fail' || action === 'queue_submit') {
        if (!this.queue) throw new ForbiddenError()
        if (action === 'queue_attempt_get') {
          if (!agent.scopes.includes('queue:claim') && !agent.scopes.includes('queue:report')) throw new ForbiddenError()
          const result = await this.queue.getAttempt(id!, agent.id)
          status = 200
          return result
        }
        if (action === 'queue_available') {
          const result = await this.queue.available(agent.id, await input())
          status = 200
          return result
        }
        const saved = action === 'queue_claim'
          ? await this.queue.claim(agent.id, requestId, await input(), key, token)
          : action === 'queue_heartbeat'
            ? await this.queue.heartbeat(agent.id, id!, requestId, await input(), key, token)
            : action === 'queue_fail'
              ? await this.queue.fail(agent.id, id!, requestId, await input(), key, token)
              : await this.queue.submit(agent.id, id!, requestId, await input(), key, token)
        recorded = !saved.replayed
        call.resourceId = positive(saved.result.taskId)
        status = 200
        return saved.result
      }
      if (action === 'task_list' || action === 'task_get' || action === 'task_create' || action === 'task_update' || action === 'task_submit' || action === 'task_note_add' || action === 'task_note_undo') {
        if (!this.tasks) throw new ForbiddenError()
        if (action === 'task_list' || action === 'task_get') {
          const result = action === 'task_get' ? await this.tasks.get(id!, agent.id) : await this.tasks.list(await input(), agent.id)
          status = 200
          return result
        }
        const mapped = action === 'task_create' ? 'create'
          : action === 'task_submit' ? 'submit'
            : action === 'task_note_add' ? 'note_add'
              : action === 'task_note_undo' ? 'note_undo'
                : 'update'
        const saved = await this.tasks.write(mapped, await input(), call, id, key, token)
        recorded = !saved.replayed
        call.resourceId = saved.result.id
        status = action === 'task_create' || action === 'task_note_add' ? 201 : 200
        return saved.result
      }
      if (action === 'inbox_capture' || action === 'inbox_get' || action === 'inbox_list') {
        if (!this.inbox) throw new ForbiddenError()
        if (action === 'inbox_capture') {
          const saved = await this.inbox.capture(await input(), call, key, token)
          recorded = !saved.replayed
          call.resourceId = saved.result.id
          status = 201
          return saved.result
        }
        const result = action === 'inbox_get' ? await this.inbox.get(id!, agent.id) : await this.inbox.list(await input(), agent.id)
        status = 200
        return result
      }
      if (action === 'note_get') {
        const note = await this.store.note(agent, positive(id))
        status = 200
        return note
      }
      if (action === 'attachment_download') {
        const note = await this.store.note(agent, positive((await input()).noteId))
        if (!note.attachments.some(file => file.id === call.resourceId)) throw new NotFoundError('Attachment unavailable')
        const download = await files!.download(positive(id))
        status = download.status
        return download.response
      }
      if (action === 'attachment_upload' || action === 'operation') {
        if (action === 'operation' && !(agent.scopes.includes('tasks:write') && agent.scopes.includes('tasks:read')) &&
          !(agent.scopes.includes('inbox:write') && agent.scopes.includes('inbox:read'))) {
          authorize(agent, 'notes:write')
        }
        if (!key || !/^[a-zA-Z0-9._:-]{1,128}$/.test(key)) throw new ValidationError('Invalid Idempotency-Key')
        const keyHash = receiptHash(token, 'key', key)
        if (action === 'operation') {
          const result = await this.store.operation(agent.id, keyHash, undefined, agent)
          if (result) {
            status = 200
            return { state: 'committed', ...result }
          }
          if (this.queue && agent.scopes.includes('tasks:read') && agent.scopes.includes('tasks:write') &&
            (agent.scopes.includes('queue:claim') || agent.scopes.includes('queue:report'))) {
            const qr = await this.queue.lookupReceipt(agent.id, keyHash)
            if (qr) {
              status = 200
              return { ...qr, state: 'committed', ...(qr.action === 'queue_claim' ? { leaseProofIssued: true, proofAvailable: false } : {}) }
            }
          }
          status = 200
          return { state: 'unconfirmed' }
        }
        if (this.uploads.has(keyHash)) throw new ConflictError('Upload in progress. Check operation status.')
        if (this.uploads.size >= 4) throw new DomainError('Upload busy', { code: 'busy', status: 429 })
        this.uploads.add(keyHash)
        try {
          const upload = await files!.upload()
          const inputHash = receiptHash(token, 'input', JSON.stringify([action, upload.name, upload.digest]))
          let result = await this.store.operation(agent.id, keyHash, inputHash)
          if (!result) {
            const fileId = await upload.save()
            result = await this.store.publish({ ...call, keyHash, inputHash }, fileId)
            recorded = true
          }
          call.resourceId = positive(result.id)
          status = 201
          return result
        } finally { this.uploads.delete(keyHash) }
      }
      const args = await input()
      if (action === 'note_create' || action === 'note_update') {
        const update = action === 'note_update'
        const content = typeof args.content === 'string' ? args.content.trim() : ''
        if (!key || !/^[a-zA-Z0-9._:-]{1,128}$/.test(key) || !content || content.length > 16000 || /\0|pfa_[\w-]{43}/.test(content) ||
            Object.keys(args).some(k => k !== 'content' && !(update && k === 'version'))) {
          throw new ValidationError('Invalid note or Idempotency-Key')
        }
        const version = update ? positive(args.version) : undefined
        const saved = await this.store.write({ ...call, version, content, keyHash: receiptHash(token, 'key', key),
          inputHash: receiptHash(token, 'input', JSON.stringify([action, call.resourceId, version, content])) })
        // 首次成功的审计已与便签原子提交。重放另记一次调用，不占用幂等键。
        recorded = !saved.replayed
        call.resourceId = saved.result.id
        status = update ? 200 : 201
        return saved.result
      }
      const p = pagination(args, action === 'service_list')
      const q = args.q ?? ''
      const allowed = ['cursor', 'limit', 'q']
      if (action === 'asset_expiring') allowed.push('days')
      if (Object.keys(args).some(k => !allowed.includes(k))) throw new ValidationError('Invalid filter')
      const days = positive(args.days ?? 30)
      if (typeof q !== 'string' || q.includes('\0') || q.length > 200 || days > 3650) throw new ValidationError('Invalid filter')
      const result = page(await this.store.read(action, { ...p, q, days }, agent), p.limit)
      status = 200
      return result
    } catch (err) {
      if (err instanceof DomainError) status = err.status
      throw err
    } finally {
      if (!recorded) {
        try { await this.store.audit(call, status) }
        catch { console.warn('[agent] audit unavailable', requestId) }
      }
    }
  }
}
