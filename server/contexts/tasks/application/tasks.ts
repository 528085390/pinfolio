import { ValidationError } from '../../../shared/domain/errors.js'
import { candidateFilters, command, filters, id, type Action, type Actor, type Row, type TaskStore } from '../domain/task.js'

export class Tasks {
  constructor(private store: TaskStore,
    private hash: (secret: string, kind: 'key' | 'input', value: string) => string,
    private ownerKey: () => string) {}

  async list(input: Row, agentId?: number) {
    return this.store.list(filters(input, agentId))
  }

  candidates(input: Row) {
    return this.store.candidates(candidateFilters(input))
  }

  get(target: string, agentId?: number) {
    return this.store.get(id(target), agentId)
  }

  async workflowComplete(): Promise<{ completed: boolean }> {
    return this.store.workflowComplete ? this.store.workflowComplete() : { completed: false }
  }

  write(action: Action, input: Row, actor: Actor, target?: string, key?: string, token?: string) {
    const cmd = command(action, input, actor, target)
    if (cmd.projectVersion && !key) throw new ValidationError('Idempotency-Key required')
    if (!actor.agentId && key === undefined) {
      if (action === 'note_add' && this.store.addNote) return this.store.addNote(cmd)
      if (action === 'note_undo' && this.store.undoNote) return this.store.undoNote(cmd)
      return this.store.write(cmd)
    }
    if (!key || !/^[a-zA-Z0-9._:-]{1,128}$/.test(key) || (actor.agentId && !token)) throw new ValidationError('Invalid Idempotency-Key')
    const secret = token ?? this.ownerKey()
    const value = [action, cmd.target, cmd.version, cmd.dependency, cmd.patch, ...(cmd.projectVersion ? [cmd.projectVersion] : [])]
    const withKey = { ...cmd, key: { keyHash: this.hash(secret, 'key', key),
      inputHash: this.hash(secret, 'input', JSON.stringify(value)) } }
    if (action === 'note_add' && this.store.addNote) return this.store.addNote(withKey)
    if (action === 'note_undo' && this.store.undoNote) return this.store.undoNote(withKey)
    return this.store.write(withKey)
  }
}
