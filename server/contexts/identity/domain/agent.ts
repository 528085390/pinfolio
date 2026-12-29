import { ConflictError, ForbiddenError, UnauthorizedError, ValidationError } from '../../../shared/domain/errors.js'

export const scopes = ['notes:read', 'notes:write', 'assets:read', 'monitors:read', 'services:read', 'inbox:read', 'inbox:write', 'tasks:read', 'tasks:write', 'queue:claim', 'queue:report', 'projects:read', 'relations:read', 'events:read', 'events:ack'] as const
export type Scope = typeof scopes[number]
export type NoteRange = number[] | '*'
export type Agent = { noteIds: NoteRange; taskIds: NoteRange; projectIds: NoteRange; id: number; scopes: Scope[]; expiresAt: number; revokedAt: number | null }
export type Grant = { noteIds: NoteRange; taskIds: NoteRange; projectIds: NoteRange; createdAt: number; name: string; description: string; scopes: Scope[]; expiresAt: number }
export type Action = 'capabilities' | 'search' | 'asset_expiring' | 'monitor_status' | 'service_list' |
  'note_create' | 'note_update' | 'note_get' | 'attachment_upload' | 'attachment_download' | 'operation' | 'inbox_capture' | 'inbox_get' | 'inbox_list' | 'denied'
  | 'task_list' | 'task_get' | 'task_create' | 'task_update' | 'task_submit'
  | 'task_note_add' | 'task_note_undo' | 'project_list' | 'project_get' | 'proposal_create'
  | 'queue_available' | 'queue_claim' | 'queue_attempt_get' | 'queue_heartbeat' | 'queue_fail' | 'queue_submit'
  | 'relation_list'
  | 'event_list' | 'event_get' | 'event_convert_task'
  | 'event_sub_create' | 'event_sub_list' | 'event_sub_update' | 'event_sub_delete'
  | 'event_sub_reset' | 'event_sub_pull' | 'event_sub_ack'
export type Audit = { agentId: number; requestId: string; action: Action; resourceId?: number }
export type Intent = Audit & { keyHash: string; inputHash: string }
export type Write = Intent & { content: string; version?: number }
export type Receipt = { id: number; version: number; updatedAt: string }
export type Page = { limit: number; cursor?: string }
export type Query = Page & { q: string; days: number }
export type Row = Record<string, unknown>

export function positive(value: unknown): number {
  if (typeof value !== 'number' && typeof value !== 'string') throw new ValidationError('Expected positive integer')
  const n = Number(value)
  if (!Number.isSafeInteger(n) ||
      n < 1 || String(n) !== String(value)) throw new ValidationError('Expected positive integer')
  return n
}

export function grant(body: Row): Grant {
  const createdAt = Date.now()
  const { taskIds = [], noteIds = [], projectIds = [], name, description = '', scopes: list = ['notes:read'], expiresAt } = body
  const expiry = typeof expiresAt === 'string' && /^\d{4}-\d\d-\d\dT.+(?:Z|[+-]\d\d:\d\d)$/.test(expiresAt) ? Date.parse(expiresAt) : NaN
  if (typeof name !== 'string' || !name.trim() || name.length > 80 ||
      typeof description !== 'string' || description.length > 500 ||
      /\0|pfa_[\w-]{43}/.test(name + description) || Object.keys(body).some(k => !['name', 'description', 'scopes', 'expiresAt', 'noteIds', 'taskIds', 'projectIds'].includes(k)) ||
      !Array.isArray(list) || !list.length || list.length > scopes.length ||
      list.some(s => !scopes.includes(s)) || !Number.isFinite(expiry) || expiry <= createdAt ||
      (taskIds !== '*' && (!Array.isArray(taskIds) || taskIds.length > 200)) ||
      (projectIds !== '*' && (!Array.isArray(projectIds) || projectIds.length > 200)) ||
      (list.includes('tasks:write') && !list.includes('tasks:read')) ||
      ((list.includes('queue:claim') || list.includes('queue:report')) && (!list.includes('tasks:read') || !list.includes('tasks:write'))) ||
      (list.includes('inbox:write') && !list.includes('inbox:read')) ||
      (list.includes('notes:write') && !list.includes('notes:read')) ||
      (list.includes('events:ack') && !list.includes('events:read')) ||
      (noteIds !== '*' && (!Array.isArray(noteIds) || noteIds.length > 200))) {
    throw new ValidationError('Invalid name, description, scopes or expiry')
  }
  const range: NoteRange = noteIds === '*' ? '*' : [...new Set<number>(noteIds.map(positive))]
  return {
    taskIds: taskIds === '*' ? '*' : [...new Set<number>(taskIds.map(positive))],
    projectIds: projectIds === '*' ? '*' : [...new Set<number>(projectIds.map(positive))],
    noteIds: range,
    createdAt,
    name: name.trim(),
    description,
    scopes: [...new Set<Scope>(list)],
    expiresAt: expiry,
  }
}

export function authorize(agent: Agent, scope?: Scope) {
  if (agent.revokedAt !== null || !(agent.expiresAt > Date.now())) throw new UnauthorizedError()
  if (scope === 'tasks:write' && !agent.scopes.includes('tasks:read')) throw new ForbiddenError()
  if ((scope === 'queue:claim' || scope === 'queue:report') && (!agent.scopes.includes('tasks:read') || !agent.scopes.includes('tasks:write'))) throw new ForbiddenError()
  if (scope === 'inbox:write' && !agent.scopes.includes('inbox:read')) throw new ForbiddenError()
  if (scope === 'notes:write' && !agent.scopes.includes('notes:read')) throw new ForbiddenError()
  if (scope === 'events:ack' && !agent.scopes.includes('events:read')) throw new ForbiddenError()
  if (scope && !agent.scopes.includes(scope)) throw new ForbiddenError()
}

export function replay(row: Row | undefined, write: Write): Receipt | undefined {
  if (!row) return
  if (row.input_hash !== write.inputHash) throw new ConflictError('Idempotency key reused')
  return { id: positive(row.resource_id), version: positive(row.note_version), updatedAt: String(row.note_updated_at) }
}

export type AgentResourceMeta = {
  notes: Record<string, { id: number; title: string; archived: boolean; scope: 'normal' | 'project_only'; projects: Array<{ id: number; name: string; archived: boolean }> }>
  projects: Record<string, { id: number; name: string; archived: boolean }>
  tasks: Record<string, { id: number; title: string; status: string; projectId: number | null; projectName: string | null }>
}

export interface AgentStore {
  note(agent: Agent, id: number): Promise<Row & { attachments: Row[] }>
  operation(agentId: number, keyHash: string, inputHash?: string, reader?: Agent): Promise<Row | undefined>
  publish(intent: Intent, id: number): Promise<Row>
  issue(grant: Grant, hash: string): Promise<number>
  list(page: Page, audit: boolean, agentId?: number): Promise<Row[]>
  resolveMeta?(items: Row[]): Promise<AgentResourceMeta>
  revoke(id: number): Promise<boolean>
  update?(id: number, input: { scopes: Scope[]; noteIds: NoteRange; taskIds: NoteRange; projectIds: NoteRange }): Promise<boolean>
  identify(hash: string): Promise<Agent | undefined>
  audit(call: Audit, status: number): Promise<void>
  read(action: Action, query: Query, agent: Agent): Promise<Row[]>
  write(command: Write): Promise<{ result: Receipt; replayed: boolean }>
}
