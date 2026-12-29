import { ValidationError } from '../../../shared/domain/errors.js'
import { manualTypes, type ManualType, type ManualEdge, type Kind, type EdgeInput, type Resource, kinds, type ResourceRef, type RelationPage, type Direction } from '../../../../shared/relations.js'

export function positive(value: unknown) {
  if ((typeof value !== 'string' && typeof value !== 'number') ||
      !/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(Number(value))) throw new ValidationError('Invalid number')
  return Number(value)
}

export function resource(input: unknown): ResourceRef {
  const { kind, id } = (input ?? {}) as ResourceRef
  if (!kinds.includes(kind)) throw new ValidationError('Invalid resource kind')
  if (kind !== 'service' && kind !== 'host') return { kind, id: positive(id) }
  if (typeof id !== 'string' || !id.trim() || id.length > 200 || id.includes('\0')) throw new ValidationError('Invalid resource ID')
  return { kind, id }
}

export const key = (ref: ResourceRef) => ref.kind + ':' + ref.id
export type Filter = { agentId?: number; root: ResourceRef; direction: Direction; cursor: number; limit: number }
export type Command = EdgeInput | { id: number; version: number }
export type Receipt = { keyHash: string; inputHash: string }
export type CandidateFilter = { kind: Kind; term: string; cursor: number }
export type Result = ManualEdge | { ok: true }

export function edgeInput(input: Record<string, unknown>): EdgeInput {
  let fromRef = resource(input.fromRef)
  let toRef = resource(input.toRef)
  const relationType = input.relationType as ManualType
  if (!manualTypes.includes(relationType) || key(fromRef) === key(toRef))
    throw new ValidationError('Invalid relation')
  // Unicode 码点顺序与 SQLite BINARY、PG C 的 UTF-8 排序一致。
  const compare = (a: string, b: string) => {
    const left = Array.from(a), right = Array.from(b)
    for (let i = 0; i < Math.min(left.length,right.length); i++)
      if (left[i] !== right[i]) return left[i].codePointAt(0)! - right[i].codePointAt(0)!
    return left.length - right.length
  }
  if (relationType === 'related' && compare(key(fromRef), key(toRef)) > 0) [fromRef,toRef] = [toRef,fromRef]
  return { fromRef, toRef, relationType }
}

export interface RelationStore {
  mutate(command: Command, receipt?: Receipt): Promise<Result>
  candidates(filter: CandidateFilter): Promise<{ items: Resource[]; nextCursor: string | null }>
  invalidate(): Promise<void>
  list(filter: Filter): Promise<RelationPage>
}
