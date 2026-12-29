import { ValidationError } from '../../../shared/domain/errors.js'
import { kinds, type Kind } from '../../../../shared/relations.js'
import { edgeInput, type Command, positive, resource, type RelationStore } from '../domain/relation.js'

export class Relations {
  constructor(private store: RelationStore,
    private hash: (secret: string, type: 'key' | 'input', value: string) => string, private secret: () => string) {}

  private write(command: Command, key?: string) {
    if (key === undefined) return this.store.mutate(command)
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(key)) throw new ValidationError('Invalid key')
    const secret = this.secret()
    return this.store.mutate(command, {
      keyHash: this.hash(secret, 'key', 'owner:relations:' + key),
      inputHash: this.hash(secret, 'input', JSON.stringify(command)),
    })
  }

  add(input: Record<string,unknown>, key?: string) {
    return this.write(edgeInput(input), key)
  }

  remove(id: string, version: unknown, key?: string) {
    return this.write({ id: positive(id), version: positive(version) }, key)
  }

  candidates(input: Record<string,string>) {
    const kind = input.kind as Kind
    const term = input.q?.trim() ?? ''
    if (!kinds.includes(kind) || term.length > 200) throw new ValidationError('Invalid search')
    return this.store.candidates({ kind, term: term.toLowerCase(), cursor: input.cursor === undefined ? 0 : positive(input.cursor) })
  }

  list(input: Record<string, unknown>, agentId?: number) {
    const { direction = 'both', limit = 20, cursor } = input
    if (direction !== 'both' && direction !== 'in' && direction !== 'out') throw new ValidationError('Invalid direction')
    if (positive(limit) > 50) throw new ValidationError('Invalid limit')
    return this.store.list({ agentId, root: resource(input), direction, limit: Number(limit), cursor: cursor === undefined ? 0 : positive(cursor) })
  }
}
