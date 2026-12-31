import { ValidationError } from '../../../shared/domain/errors.js'
import {
  isSafeIdempotencyKey,
  parseAvailableFilters,
  parseClaimCommand,
  parseFailCommand,
  parseHeartbeatCommand,
  parseOwnerActionCommand,
  parseSubmitCommand,
  positive,
  type QueueEvent,
  type QueueStore,
  type Row,
} from '../domain/queue.js'

export interface QueueDeps {
  store: QueueStore
  hashKey: (secret: string, kind: 'key' | 'input', value: string) => string
  hashProof: (proof: string) => string
  generateProof: () => string
  onEvent?: (event: QueueEvent) => void | Promise<unknown>
  onWarn?: (msg: string) => void
}

function requireKey(key: string | undefined, token: string): string {
  if (!isSafeIdempotencyKey(key) || !token) throw new ValidationError('Invalid Idempotency-Key')
  return key
}

export class Queue {
  constructor(private deps: QueueDeps) {}

  private async emit(event: QueueEvent | undefined) {
    if (!event || !this.deps.onEvent) return
    try {
      await this.deps.onEvent(event)
    } catch (err) {
      this.deps.onWarn?.('[queue] event publish failed: ' + (err instanceof Error ? err.message : String(err)))
    }
  }

  available(agentId: number, input: Row) {
    return this.deps.store.available(agentId, parseAvailableFilters(input))
  }

  getAttempt(attemptId: string, agentId: number) {
    return this.deps.store.getAttempt(positive(attemptId, 'Invalid attemptId'), agentId)
  }

  listTaskAttempts(taskId: string) {
    return this.deps.store.listTaskAttempts(positive(taskId, 'Invalid taskId'))
  }

  async claim(agentId: number, requestId: string, input: Row, key: string | undefined, token: string) {
    const safeKey = requireKey(key, token)
    const parsed = parseClaimCommand(input)
    const leaseProof = this.deps.generateProof()
    const keyHash = this.deps.hashKey(token, 'key', safeKey)
    const inputHash = this.deps.hashKey(token, 'input', JSON.stringify(['queue_claim', parsed.taskId ?? null, parsed.workerId, parsed.version ?? null, parsed.operationId ?? null]))
    const out = await this.deps.store.claim({
      ...parsed,
      agentId,
      requestId,
      key: { keyHash, inputHash },
      leaseProof,
      leaseIdHash: this.deps.hashProof(leaseProof),
    })
    if (!out.replayed) await this.emit(out.event)
    return { result: out.result, replayed: out.replayed }
  }

  async heartbeat(agentId: number, attemptId: string, requestId: string, input: Row, key: string | undefined, token: string) {
    const safeKey = requireKey(key, token)
    const id = positive(attemptId, 'Invalid attemptId')
    const parsed = parseHeartbeatCommand(input)
    const keyHash = this.deps.hashKey(token, 'key', safeKey)
    const leaseIdHash = this.deps.hashProof(parsed.leaseProof)
    const inputHash = this.deps.hashKey(token, 'input', JSON.stringify([
      'queue_heartbeat', id, parsed.fencingEpoch, leaseIdHash, parsed.version,
      parsed.taskVersion ?? null, parsed.progress ?? null, parsed.checkpointRef ?? null, parsed.externalRunId ?? null,
      ...(parsed.kettu ? [parsed.kettu] : []),
    ]))
    return this.deps.store.heartbeat({
      ...parsed,
      attemptId: id,
      agentId,
      requestId,
      key: { keyHash, inputHash },
      leaseIdHash,
    })
  }

  async fail(agentId: number, attemptId: string, requestId: string, input: Row, key: string | undefined, token: string) {
    const safeKey = requireKey(key, token)
    const id = positive(attemptId, 'Invalid attemptId')
    const parsed = parseFailCommand(input)
    const keyHash = this.deps.hashKey(token, 'key', safeKey)
    const leaseIdHash = this.deps.hashProof(parsed.leaseProof)
    const inputHash = this.deps.hashKey(token, 'input', JSON.stringify([
      'queue_fail', id, parsed.fencingEpoch, leaseIdHash, parsed.version,
      parsed.taskVersion ?? null, parsed.failureCode, parsed.reason, parsed.retryClass,
    ]))
    const out = await this.deps.store.fail({
      ...parsed,
      attemptId: id,
      agentId,
      requestId,
      key: { keyHash, inputHash },
      leaseIdHash,
    })
    if (!out.replayed) await this.emit(out.event)
    return { result: out.result, replayed: out.replayed }
  }

  async submit(agentId: number, attemptId: string, requestId: string, input: Row, key: string | undefined, token: string) {
    const safeKey = requireKey(key, token)
    const id = positive(attemptId, 'Invalid attemptId')
    const parsed = parseSubmitCommand(input)
    const keyHash = this.deps.hashKey(token, 'key', safeKey)
    const leaseIdHash = this.deps.hashProof(parsed.leaseProof)
    const inputHash = this.deps.hashKey(token, 'input', JSON.stringify([
      'queue_submit', id, parsed.fencingEpoch, leaseIdHash, parsed.version,
      parsed.taskVersion, parsed.summary, parsed.resultNoteId,
    ]))
    const out = await this.deps.store.submit({
      ...parsed,
      attemptId: id,
      agentId,
      requestId,
      key: { keyHash, inputHash },
      leaseIdHash,
    })
    if (!out.replayed) await this.emit(out.event)
    return { result: out.result, replayed: out.replayed }
  }

  async ownerAction(taskId: string, action: 'release' | 'retry' | 'cancel', requestId: string, input: Row) {
    const id = positive(taskId, 'Invalid taskId')
    const parsed = parseOwnerActionCommand(action, input)
    const out = await this.deps.store.ownerAction({
      ...parsed,
      taskId: id,
      requestId,
    })
    await this.emit(out.event)
    return out.result
  }

  async expireDue(limit = 100) {
    const out = await this.deps.store.expireDue(limit)
    for (const ev of out.events) {
      await this.emit(ev)
    }
    return { expired: out.expired, requeued: out.requeued, unknown: out.unknown }
  }

  lookupReceipt(agentId: number, keyHash: string) {
    return this.deps.store.lookupReceipt(agentId, keyHash)
  }
}
