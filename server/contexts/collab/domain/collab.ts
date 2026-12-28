import { ConflictError, ValidationError } from '../../../shared/domain/errors.js'

export type Row = Record<string, unknown>
export type ProposalRisk = 'low' | 'medium' | 'high'
export type ProposalStatus = 'open' | 'acknowledged' | 'dismissed'
export const PROPOSAL_ACTION_TYPES = [
  'review_note',
  'update_task',
  'link_resource',
  'flag_risk',
  'suggest_followup',
  'advisory',
] as const
export type ProposalActionType = typeof PROPOSAL_ACTION_TYPES[number]

export type EvidenceRef = {
  kind: 'note' | 'task' | 'asset' | 'service' | 'host' | 'monitor' | 'project' | 'receipt'
  id: string
  label?: string
}

const EVIDENCE_KINDS = new Set(['note', 'task', 'asset', 'service', 'host', 'monitor', 'project', 'receipt'])

const invalid = (msg = 'Invalid collab input'): never => { throw new ValidationError(msg) }
export const conflict = (msg = 'Proposal changed. Refresh before continuing.'): never => { throw new ConflictError(msg) }

export function positiveId(value: unknown): number {
  const n = Number(value)
  if (!Number.isSafeInteger(n) || n < 1 || (n !== value && String(n) !== String(value))) {
    throw new ValidationError('Expected positive integer')
  }
  return n
}

function cleanText(value: unknown, max: number, required = false): string {
  if (typeof value !== 'string' || value.length > max || /\0|[\uD800-\uDFFF]|pfa_[\w-]{43}/u.test(value) || (required && !value.trim())) {
    invalid()
  }
  return (value as string).trim()
}

function allowedFields(input: Row, allowed: string[]) {
  if (Object.keys(input).some(k => !allowed.includes(k))) invalid('Unexpected field')
}

export function parsePageFilter(input: Row, extra: string[] = []) {
  allowedFields(input, ['limit', 'cursor', 'agentId', 'taskId', 'status', ...extra])
  const limit = input.limit === undefined ? 20 : positiveId(input.limit)
  if (limit > 50) invalid('Limit cannot exceed 50')
  const cursor = input.cursor === undefined ? undefined : positiveId(input.cursor)
  const agentId = input.agentId === undefined || input.agentId === '' ? undefined : positiveId(input.agentId)
  const taskId = input.taskId === undefined || input.taskId === '' ? undefined : positiveId(input.taskId)
  const status = input.status === undefined || input.status === '' ? undefined : cleanText(input.status, 40)
  return { limit, cursor, agentId, taskId, status }
}

export function parseCreateProposal(input: Row) {
  allowedFields(input, ['taskId', 'projectId', 'actionType', 'riskLevel', 'summary', 'evidenceRefs'])
  const actionType = typeof input.actionType === 'string' && (PROPOSAL_ACTION_TYPES as readonly string[]).includes(input.actionType)
    ? input.actionType as ProposalActionType
    : invalid('Invalid proposal actionType')
  const riskLevel = typeof input.riskLevel === 'string' && ['low', 'medium', 'high'].includes(input.riskLevel)
    ? input.riskLevel as ProposalRisk
    : invalid('Invalid proposal riskLevel')
  const summary = cleanText(input.summary, 1000, true)
  const taskId = input.taskId == null ? null : positiveId(input.taskId)
  const projectId = input.projectId == null ? null : positiveId(input.projectId)
  let evidenceRefs: EvidenceRef[] = []
  if (input.evidenceRefs !== undefined) {
    const refs = input.evidenceRefs
    if (!Array.isArray(refs) || refs.length > 20) invalid('Invalid evidenceRefs')
    evidenceRefs = (refs as unknown[]).map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) invalid('Invalid evidence ref')
      const obj = item as Row
      allowedFields(obj, ['kind', 'id', 'label'])
      if (typeof obj.kind !== 'string' || !EVIDENCE_KINDS.has(obj.kind)) invalid('Invalid evidence kind')
      const id = cleanText(String(obj.id ?? ''), 120, true)
      const label = obj.label === undefined ? undefined : cleanText(obj.label, 120)
      return { kind: obj.kind as EvidenceRef['kind'], id, ...(label ? { label } : {}) }
    })
  }
  return { taskId, projectId, actionType, riskLevel, summary, evidenceRefs }
}

export function parseProposalDecision(input: Row) {
  allowedFields(input, ['version'])
  return { version: positiveId(input.version) }
}

export interface CollabStore {
  overview(): Promise<Row>
  activities(filter: ReturnType<typeof parsePageFilter>): Promise<{ items: Row[]; nextCursor: string | null }>
  audit(filter: ReturnType<typeof parsePageFilter>): Promise<{ items: Row[]; nextCursor: string | null }>
  listProposals(filter: ReturnType<typeof parsePageFilter>): Promise<{ items: Row[]; nextCursor: string | null }>
  createProposal(data: ReturnType<typeof parseCreateProposal>, actor: { agentId?: number; requestId: string }): Promise<Row>
  decideProposal(id: number, version: number, status: 'acknowledged' | 'dismissed'): Promise<Row>
}
