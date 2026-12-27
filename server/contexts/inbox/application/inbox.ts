import { NotFoundError } from '../../../shared/domain/errors.js'
import { capture, change, filters, id, invalid, type Actor, type InboxStore, type Input, type Key } from '../domain/inbox.js'

export class Inbox {
  constructor(private store: InboxStore,
    private hash: (secret: string, kind: 'key' | 'input', value: string) => string,
    private ownerKey: () => string) {}

  private receipt(action: string, value: unknown, key?: string, token?: string): Key | undefined {
    if (!token && key === undefined) return
    if (!key || !/^[a-zA-Z0-9._:-]{1,128}$/.test(key)) invalid()
    const secret = token ?? this.ownerKey()
    return { keyHash: this.hash(secret, 'key', key), inputHash: this.hash(secret, 'input', JSON.stringify([action, value])) }
  }

  capture(input: Input, actor: Actor, key?: string, token?: string) {
    if (actor.agentId && !token) invalid()
    const data = capture(input, !!actor.agentId)
    return this.store.write({ ...actor, action: 'inbox_capture', capture: data,
      key: this.receipt('inbox_capture', data, key, token) })
  }

  async update(itemId: string, input: Input, requestId: string, convert: boolean, key?: string) {
    const target = id(itemId)
    const edit = change(input, convert)
    const action = convert ? 'inbox_convert' : 'inbox_patch'
    const saved = await this.store.write({ id: target, requestId, action, edit,
      key: this.receipt(action, [target, edit], key) })
    return saved.result
  }

  async get(itemId: string, agentId?: number) {
    const row = await this.store.find(id(itemId), agentId)
    if (!row) throw new NotFoundError('Inbox item unavailable')
    return row
  }

  async list(input: Input, agentId?: number) {
    const query = filters(input, agentId)
    const rows = await this.store.list(query)
    const items = rows.slice(0, query.limit)
    const last = items.at(-1)
    return { items, nextCursor: rows.length > items.length ? last!.capturedAt + '|' + last!.id : null }
  }
}
