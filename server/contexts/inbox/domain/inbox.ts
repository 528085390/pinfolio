import { createHash } from 'node:crypto'
import { ConflictError, ValidationError } from '../../../shared/domain/errors.js'

export type Input = Record<string, unknown>
export type Actor = { agentId?: number; requestId: string }
export type Key = { keyHash: string; inputHash: string }
export type NoteScope = 'normal' | 'project_only'
export type ProjectRef = { id: number; version: number }
export type TaskDispatchMeta = {
  id: number
  status: string
  assigneeKind: 'owner' | 'agent'
  assigneeId: string
  assigneeName: string
  queueEnabled: boolean
  queueState: string
  dueDate: string | null
  dueAt: string | null
}
export type Receipt = {
  id: number
  version: number
  updatedAt: string
  noteId?: number
  taskId?: number
  deduplicated?: boolean
  projectIds?: number[]
  scope?: NoteScope
  assigneeKind?: 'owner' | 'agent'
  assigneeId?: string
  assigneeName?: string
  queueEnabled?: boolean
  queueState?: string
}
const sources = ['web', 'link', 'text', 'agent', 'api']
const priorities = ['low', 'normal', 'high']
const scopes: NoteScope[] = ['normal', 'project_only']

export function invalid(): never { throw new ValidationError('Invalid inbox input') }
export function conflict(): never { throw new ConflictError('Inbox item changed. Refresh before continuing.') }
export function id(value: unknown) {
  if (typeof value !== 'string' && typeof value !== 'number') invalid()
  const n = Number(value)
  if (!Number.isSafeInteger(n) || n < 1 || (value !== n && value !== String(n))) invalid()
  return n
}
function str(value: unknown, max: number) {
  if (typeof value !== 'string' || /[\uD800-\uDFFF]/u.test(value) || value.length > max || value.includes('\0')) invalid()
  return value
}
function choice(value: unknown, choices: string[]) {
  return typeof value === 'string' && choices.includes(value) ? value : invalid()
}
function fields(input: Input, allowed: string[]) {
  if (Object.keys(input).some(k => !allowed.includes(k))) invalid()
}
function tags(value: unknown) {
  if (!Array.isArray(value) || value.length > 30) invalid()
  return [...new Set(value.map(t => {
    const name = str(t, 64).trim().replace(/^#/, '')
    return /^[\p{L}\p{N}_/-]+$/u.test(name) ? name : invalid()
  }))]
}

// URL 解析器只做校验，不能拿序列化结果做指纹（会改写路径和转义）。
export function normalizeUrl(raw: string) {
  const match = /^(https?):\/\/(\[[^\]]+\]|[^/:?#@]+)(?::(\d+))?([/?#].*)?$/i.exec(raw)
  if (!match || /[\s\\\x00-\x1f\x7f]/.test(raw) || !URL.canParse(raw)) invalid()
  const [, protocol, host, port, rest = ''] = match
  const scheme = protocol.toLowerCase()
  const custom = port && Number(port) !== (scheme === 'http' ? 80 : 443)
  return scheme + '://' + host.toLowerCase() + (custom ? ':' + port : '') + rest
}

export function capture(input: Input, agent: boolean) {
  if (agent && /pfa_[\w-]{43}/.test(JSON.stringify(input))) invalid()
  const common = ['title', 'content', 'sourceType', 'sourceUrl', 'priority', 'tags']
  fields(input, agent ? common : [...common, 'allowDuplicate', 'originItemId', 'uploadIntents'])
  const content = str(input.content === undefined ? '' : input.content, 16000)
  const text = content.replace(/\r\n?/g, '\n').trim()
  const url = input.sourceUrl == null ? (/^https?:\/\/\S+$/i.test(text) ? text : null) : str(input.sourceUrl, 4096)
  if ((!text && !url) || url === '' || (url && url.length > 4096)) invalid()
  const normalized = url ? normalizeUrl(url) : null
  const sha = (s: string) => createHash('sha256').update(s).digest('hex')
  const fingerprint = sha(normalized ? 'url:' + normalized : 'text:' + sha(text))
  const title = str(input.title === undefined ? '' : input.title, 200).trim() ||
    Array.from(url ? new URL(url).hostname : text.split('\n')[0]).slice(0, 80).join('')
  const duplicate = input.allowDuplicate === true
  if (input.allowDuplicate !== undefined && typeof input.allowDuplicate !== 'boolean') invalid()
  const origin = input.originItemId === undefined ? null : id(input.originItemId)
  if (origin && !duplicate) invalid()
  let uploadIntents: Array<{ key: string; name: string; bytes: number; mime: string }> | undefined
  if (!agent && input.uploadIntents !== undefined) {
    if (!Array.isArray(input.uploadIntents) || input.uploadIntents.length > 20) invalid()
    const seen = new Set<string>()
    uploadIntents = input.uploadIntents.map(entry => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) invalid()
      const obj = entry as Input
      fields(obj, ['key', 'name', 'bytes', 'mime'])
      const key = str(obj.key, 128).trim()
      if (!/^[a-zA-Z0-9._:-]{1,128}$/.test(key) || seen.has(key)) invalid()
      seen.add(key)
      const name = str(obj.name ?? '', 255).trim()
      const bytes = obj.bytes === undefined ? 0 : Number(obj.bytes)
      if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > 25 * 1024 * 1024) invalid()
      const mime = str(obj.mime ?? '', 128).trim().toLowerCase()
      return { key, name, bytes, mime }
    })
  }
  return { title, content, url, normalized, fingerprint, duplicate, origin,
    source: choice(input.sourceType ?? (agent ? 'agent' : url ? 'link' : 'text'), sources),
    priority: choice(input.priority ?? 'normal', priorities), tags: tags(input.tags ?? []),
    ...(uploadIntents !== undefined ? { uploadIntents } : {}) }
}

function parseProjects(value: unknown): ProjectRef[] {
  if (!Array.isArray(value) || value.length > 20) invalid()
  const seen = new Set<number>()
  return value.map(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) invalid()
    const obj = entry as Input
    fields(obj, ['id', 'version'])
    const projectId = id(obj.id)
    if (seen.has(projectId)) invalid()
    seen.add(projectId)
    return { id: projectId, version: id(obj.version) }
  })
}

function day(s: string) {
  if (!/^\d{4}-\d\d-\d\d$/.test(s) || s.startsWith('0000') || !Number.isFinite(Date.parse(s)) ||
    new Date(s).toISOString().slice(0, 10) !== s) invalid()
  return s
}

function instant(s: string) {
  day(s.slice(0, 10))
  if (!/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(s) ||
    !Number.isFinite(Date.parse(s))) invalid()
  return new Date(s).toISOString()
}

const taskQueuePolicies = ['manual_only', 'safe_readonly', 'idempotent']
const taskDispatchFields = [
  'assigneeKind', 'assigneeId', 'dueDate', 'dueAt',
  'queueEnabled', 'queuePolicy', 'queueMaxAttempts', 'queueLeaseTtlS', 'queueAutoRetry',
]

export function change(input: Input, convert: boolean) {
  fields(input, convert
    ? ['version', 'content', 'tags', 'targetKind', 'projects', 'scope', 'title', 'priority', ...taskDispatchFields]
    : ['version', 'title', 'tags', 'priority', 'status'])
  if (!convert && Object.keys(input).length < 2) invalid()
  const targetKind = input.targetKind === undefined ? undefined : choice(input.targetKind, ['note', 'task']) as 'note' | 'task'
  const effectiveKind = targetKind ?? 'note'
  const title = input.title === undefined ? undefined : str(input.title, 200).trim()
  if (title === '') invalid()
  const priority = input.priority === undefined ? undefined : choice(input.priority, priorities)
  const scope = input.scope === undefined ? undefined : choice(input.scope, scopes) as NoteScope
  const projects = input.projects === undefined ? undefined : parseProjects(input.projects)

  let assigneeKind: 'owner' | 'agent' | undefined
  let assigneeId: string | undefined
  let dueDate: string | null | undefined
  let dueAt: string | null | undefined
  let queueEnabled: boolean | undefined
  let queuePolicy: 'manual_only' | 'safe_readonly' | 'idempotent' | undefined
  let queueMaxAttempts: number | undefined
  let queueLeaseTtlS: number | undefined
  let queueAutoRetry: boolean | undefined

  if (convert) {
    if (effectiveKind === 'note') {
      if (title !== undefined || priority !== undefined) invalid()
      if (taskDispatchFields.some(k => k in input)) invalid()
    }
    if (effectiveKind === 'task' && scope !== undefined) invalid()
    if (effectiveKind === 'task' && projects && projects.length > 1) {
      throw new ValidationError('A task can only belong to one project', { code: 'single_project_only', includeCode: true })
    }
    if (scope === 'project_only' && (!projects || projects.length === 0)) {
      throw new ValidationError('At least one active project is required for project-only notes', {
        code: 'no_active_project',
        includeCode: true,
      })
    }
    if (effectiveKind === 'task') {
      if ('assigneeKind' in input || 'assigneeId' in input) {
        assigneeKind = input.assigneeKind === undefined
          ? (input.assigneeId != null && input.assigneeId !== 'owner' ? 'agent' : 'owner')
          : choice(input.assigneeKind, ['owner', 'agent']) as 'owner' | 'agent'
        if (assigneeKind === 'owner') {
          if (input.assigneeId != null && input.assigneeId !== 'owner') invalid()
          assigneeId = 'owner'
        } else {
          assigneeId = String(id(input.assigneeId))
        }
      }
      if ('dueDate' in input || 'dueAt' in input) {
        if (input.dueDate != null && input.dueAt != null) invalid()
        dueDate = input.dueDate == null ? null : day(str(input.dueDate, 10).trim())
        dueAt = input.dueAt == null ? null : instant(str(input.dueAt, 40).trim())
      }
      if ('queueEnabled' in input) {
        if (typeof input.queueEnabled !== 'boolean') invalid()
        queueEnabled = input.queueEnabled
        if (queueEnabled && assigneeKind !== 'agent') invalid()
      }
      const hasQueueTunables = ['queuePolicy', 'queueMaxAttempts', 'queueLeaseTtlS', 'queueAutoRetry'].some(k => k in input)
      if (hasQueueTunables && assigneeKind !== 'agent' && queueEnabled !== false) invalid()
      if ('queuePolicy' in input) {
        queuePolicy = choice(input.queuePolicy, taskQueuePolicies) as 'manual_only' | 'safe_readonly' | 'idempotent'
      }
      if ('queueMaxAttempts' in input) {
        const n = id(input.queueMaxAttempts)
        if (n > 20) invalid()
        queueMaxAttempts = n
      }
      if ('queueLeaseTtlS' in input) {
        const n = id(input.queueLeaseTtlS)
        if (n < 30 || n > 86400) invalid()
        queueLeaseTtlS = n
      }
      if ('queueAutoRetry' in input) {
        if (typeof input.queueAutoRetry !== 'boolean') invalid()
        queueAutoRetry = input.queueAutoRetry
        if (queueAutoRetry && (queuePolicy ?? 'manual_only') === 'manual_only') invalid()
      }
    }
  }
  return {
    version: id(input.version),
    title,
    targetKind,
    status: input.status === undefined ? undefined : choice(input.status, ['pending', 'dismissed']),
    priority,
    tags: input.tags === undefined ? undefined : tags(input.tags),
    content: input.content === undefined ? undefined : str(input.content, 16000),
    projects,
    scope,
    assigneeKind,
    assigneeId,
    dueDate,
    dueAt,
    queueEnabled,
    queuePolicy,
    queueMaxAttempts,
    queueLeaseTtlS,
    queueAutoRetry,
  }
}

export function checkVersion(row: Input, edit: ReturnType<typeof change>, convert: boolean) {
  if (row.version !== edit.version || row.status === 'converted' ||
      (convert && row.status !== 'pending') || edit.status === row.status) conflict()
}

export function parseTags(value: unknown): string[] {
  return typeof value === 'string' ? JSON.parse(value) : value as string[]
}
export function noteText(row: Input, edit: ReturnType<typeof change>) {
  const content = edit.content ?? String(row.content)
  const url = row.source_url === content.trim() ? null : row.source_url
  const labels = (edit.tags ?? parseTags(row.tags)).map(tag => '#' + tag).join(' ')
  return [row.title, content, url, labels].filter(Boolean).join('\n\n')
}

export function filters(input: Input, agentId?: number) {
  fields(input, ['status', 'sourceType', 'tag', 'q', 'cursor', 'limit', ...(agentId ? [] : ['space'])])
  const limit = id(input.limit ?? 20)
  if (limit > 50) invalid()
  const space = agentId ? 'agent:' + agentId : str(input.space ?? '', 64)
  if (space && !/^(owner|agent:[1-9]\d*)$/.test(space)) invalid()
  const cursor = input.cursor === undefined ? undefined : str(input.cursor, 64).split('|')
  if (cursor && (cursor.length !== 2 || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(cursor[0]) ||
      !Number.isFinite(Date.parse(cursor[0])) || !id(cursor[1]))) invalid()
  return { agentId, limit, space, cursor, q: str(input.q ?? '', 200).trim(), tag: str(input.tag ?? '', 64),
    status: choice(input.status ?? 'pending', ['pending', 'dismissed', 'converted', 'all']),
    source: input.sourceType === undefined ? undefined : choice(input.sourceType, sources) }
}

export type Filter = ReturnType<typeof filters>
export type Mutation = (Actor & { key?: Key }) & (
  | { action: 'inbox_capture'; capture: ReturnType<typeof capture> }
  | { action: 'inbox_convert' | 'inbox_patch'; id: number; edit: ReturnType<typeof change> }
)
export interface InboxStore {
  find(itemId: number, agentId?: number): Promise<Input | undefined>
  list(filter: Filter): Promise<Input[]>
  write(cmd: Mutation): Promise<{ result: Receipt; replayed: boolean }>
}
