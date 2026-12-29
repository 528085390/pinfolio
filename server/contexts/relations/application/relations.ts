import { ValidationError } from '../../../shared/domain/errors.js'
import { positive, resource, type RelationStore } from '../domain/relation.js'

export class Relations {
  constructor(private store: RelationStore) {}

  list(input: Record<string, unknown>) {
    const { direction = 'both', limit = 20, cursor } = input
    if (direction !== 'both' && direction !== 'in' && direction !== 'out') throw new ValidationError('Invalid direction')
    if (positive(limit) > 50) throw new ValidationError('Invalid limit')
    return this.store.list({ root: resource(input), direction, limit: Number(limit), cursor: cursor === undefined ? 0 : positive(cursor) })
  }
}
