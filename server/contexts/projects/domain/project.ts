import { ConflictError, ValidationError } from '../../../shared/domain/errors.js'
import type { TaskExecutionCounts } from '../../../../shared/kettu.js'

export type Row = Record<string, unknown>
export type LinkKind = 'note' | 'task' | 'asset' | 'service' | 'host' | 'monitor'
export const LINK_KINDS: readonly LinkKind[] = ['note', 'task', 'asset', 'service', 'host', 'monitor'] as const
export const NUMERIC_KINDS: ReadonlySet<LinkKind> = new Set(['note', 'task', 'asset', 'monitor'])

export type ProjectSummary = {
  id: number
  name: string
  description: string
  archived: boolean
  version: number
  createdAt: string
  updatedAt: string
  archivedAt: string | null
  counts: Record<LinkKind, number>
}

export type ProjectLinkItem = {
  id: number
  kind: LinkKind
  resourceId: string
  title: string | null
  status: 'available' | 'unavailable'
  meta?: Record<string, unknown>
  createdAt: string
}

export type ProjectDetail = ProjectSummary & {
  taskExecution?: TaskExecutionCounts
  phase?: string
  nextCursor?: string | null
  links: ProjectLinkItem[]
  grouped: Record<LinkKind, ProjectLinkItem[]>
  taskProgress?: {
    todo: number
    doing: number
    in_review: number
    done: number
    cancelled: number
    blocked?: number
  }
}

export type ProjectListFilter = {
  archived?: boolean
  q?: string
  limit: number
  cursor?: number
  agentId?: number
}

export type Candidate = { resourceId: string; title: string; status: string }
export type CandidatePage = { items: Candidate[]; nextCursor: string | null }

export function parseCandidates(input: Row) {
  allowedFields(input, ['kind', 'q', 'cursor'])
  const kind = normalizeLinkKind(input.kind)
  const q = input.q === undefined ? '' : cleanText(input.q, 200)
  const cursor = input.cursor === undefined ? 0 : positiveId(input.cursor)
  return { kind, q, cursor }
}

export type SuggestionItem = {
  kind: LinkKind
  resourceId: string
  title: string
  matchedTag: string
}

const invalid = (msg = 'Invalid project input'): never => { throw new ValidationError(msg) }
export const conflict = (msg = 'Project changed. Refresh before continuing.'): never => { throw new ConflictError(msg) }

export function positiveId(value: unknown, msg = 'Expected positive integer'): number {
  const n = Number(value)
  if (!Number.isSafeInteger(n) || n < 1 || (n !== value && String(n) !== String(value))) {
    throw new ValidationError(msg)
  }
  return n
}

export function cleanText(value: unknown, max: number, required = false): string {
  if (typeof value !== 'string' || value.length > max || /\0|[\uD800-\uDFFF]/u.test(value) || (required && !value.trim())) {
    invalid()
  }
  return (value as string).trim()
}

export function normalizeLinkKind(value: unknown): LinkKind {
  if (typeof value === 'string' && (LINK_KINDS as readonly string[]).includes(value)) return value as LinkKind
  return invalid('Invalid resource kind')
}

export function normalizeResourceId(kind: LinkKind, value: unknown): string {
  if (NUMERIC_KINDS.has(kind)) return String(positiveId(value, 'Resource ID must be a positive integer'))
  const s = cleanText(value, 160, true)
  if (/[\s/\\]/.test(s)) invalid('Invalid resource identifier')
  return s
}

function allowedFields(input: Row, allowed: string[]) {
  if (Object.keys(input).some(k => !allowed.includes(k))) invalid('Unexpected field')
}

export function parseProjectListFilter(input: Row, agentId?: number): ProjectListFilter {
  allowedFields(input, ['archived', 'q', 'limit', 'cursor'])
  const limit = input.limit === undefined ? 20 : positiveId(input.limit)
  if (limit > 50) invalid('Limit cannot exceed 50')
  const q = input.q === undefined ? '' : cleanText(input.q, 200)
  const cursor = input.cursor === undefined ? undefined : positiveId(input.cursor)
  let archived: boolean | undefined = false
  if (input.archived !== undefined) {
    if (input.archived === 'true' || input.archived === '1' || input.archived === true) archived = true
    else if (input.archived === 'false' || input.archived === '0' || input.archived === false) archived = false
    else invalid('Invalid archived flag')
  }
  if (agentId) {
    archived = false
  }
  return { archived, q, limit, cursor, agentId }
}

export function parseCreateProject(input: Row) {
  allowedFields(input, ['name', 'description'])
  return {
    name: cleanText(input.name, 120, true),
    description: input.description === undefined ? '' : cleanText(input.description, 4000),
  }
}

export function parseUpdateProject(input: Row) {
  allowedFields(input, ['name', 'description', 'phase', 'version'])
  const version = positiveId(input.version, 'Expected positive version')
  const patch: { name?: string; description?: string; phase?: string } = {}
  if ('phase' in input) patch.phase = cleanText(input.phase, 80)
  if ('name' in input) patch.name = cleanText(input.name, 120, true)
  if ('description' in input) patch.description = cleanText(input.description, 4000)
  if (!Object.keys(patch).length) invalid('Nothing to update')
  return { version, patch }
}

export function parseVersionInput(input: Row) {
  allowedFields(input, ['version'])
  return positiveId(input.version, 'Expected positive version')
}

export function parseAddLink(input: Row) {
  allowedFields(input, ['kind', 'id', 'resourceId'])
  if ('id' in input && 'resourceId' in input) invalid('Provide id or resourceId, not both')
  const kind = normalizeLinkKind(input.kind)
  const resourceId = normalizeResourceId(kind, 'resourceId' in input ? input.resourceId : input.id)
  return { kind, resourceId }
}

export function emptyCounts(): Record<LinkKind, number> {
  return { note: 0, task: 0, asset: 0, service: 0, host: 0, monitor: 0 }
}

export function emptyGrouped(): Record<LinkKind, ProjectLinkItem[]> {
  return { note: [], task: [], asset: [], service: [], host: [], monitor: [] }
}

export type NoteWrite = {
  projectId: number; version: number; content: string; pinned: boolean
  keyHash: string; inputHash: string; requestId: string
}

export interface ProjectStore {
  createNote(input: NoteWrite): Promise<{ id: number; projectId: number }>
  list(filter: ProjectListFilter): Promise<{ items: ProjectSummary[]; nextCursor: string | null }>
  get(projectId: number, opts?: { agentId?: number; q?: string; materials?: boolean; cursor?: number }): Promise<ProjectDetail>
  create(input: { name: string; description: string }): Promise<ProjectSummary>
  update(projectId: number, version: number, patch: { name?: string; description?: string; phase?: string }): Promise<ProjectSummary>
  setArchived(projectId: number, version: number, archived: boolean): Promise<ProjectSummary & { orphanedProjectOnlyNotes?: Array<{ id: number; title: string }> }>
  addLink(projectId: number, kind: LinkKind, resourceId: string): Promise<{ link: ProjectLinkItem; created: boolean }>
  removeLink(projectId: number, linkIdOrSpec: { linkId?: number; kind?: LinkKind; resourceId?: string }): Promise<{ ok: true; noteScopeWarning?: { noteId: number; scope: 'project_only'; activeProjectCount: number } }>
  candidates(projectId: number, filter: ReturnType<typeof parseCandidates>): Promise<CandidatePage>
  suggest(projectId: number, tag?: string): Promise<SuggestionItem[]>
}
