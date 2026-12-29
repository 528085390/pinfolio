import { ValidationError } from '../../../shared/domain/errors.js'
import { kinds, type ResourceRef, type RelationPage, type Direction } from '../../../../shared/relations.js'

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
export type Filter = { root: ResourceRef; direction: Direction; cursor: number; limit: number }
export interface RelationStore {
  list(filter: Filter): Promise<RelationPage>
}
