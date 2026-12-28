import { ValidationError } from '../../../shared/domain/errors.js'
import { command, filters, id, type Action, type Actor, type Row, type TaskStore } from '../domain/task.js'

export class Tasks {
  constructor(private store: TaskStore,
    private hash: (secret: string, kind: 'key' | 'input', value: string) => string,
    private ownerKey: () => string) {}

  async list(input: Row, agentId?: number) {
    const query = filters(input, agentId)
    const rows = await this.store.list(query)
    const items = rows.slice(0, query.limit)
    return { items, nextCursor: rows.length > items.length ? String(items.at(-1)!.id) : null }
  }

  get(target: string, agentId?: number) {
    return this.store.get(id(target), agentId)
  }

  write(action: Action, input: Row, actor: Actor, target?: string, key?: string, token?: string) {
    const cmd = command(action, input, actor, target)
    if (!actor.agentId && key === undefined) {
      if (action === 'note_add' && this.store.addNote) return this.store.addNote(cmd)
      if (action === 'note_undo' && this.store.undoNote) return this.store.undoNote(cmd)
      return this.store.write(cmd)
    }
    if (!key || !/^[a-zA-Z0-9._:-]{1,128}$/.test(key) || (actor.agentId && !token)) throw new ValidationError('Invalid Idempotency-Key')
    const secret = token ?? this.ownerKey()
    const value = [action, cmd.target, cmd.version, cmd.dependency, cmd.patch]
    const withKey = { ...cmd, key: { keyHash: this.hash(secret, 'key', key),
      inputHash: this.hash(secret, 'input', JSON.stringify(value)) } }
    if (action === 'note_add' && this.store.addNote) return this.store.addNote(withKey)
    if (action === 'note_undo' && this.store.undoNote) return this.store.undoNote(withKey)
    return this.store.write(withKey)
  }
}
