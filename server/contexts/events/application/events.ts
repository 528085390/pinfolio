import { ValidationError } from '../../../shared/domain/errors.js'
import {
  EVENT_SOURCES,
  nonNegative,
  parseConvertTaskInput,
  parseEventFilter,
  parseHandlingInput,
  parseHostAlertRuleCreate,
  parseHostAlertRuleUpdate,
  parseResetInput,
  parseSubscriptionCreate,
  parseSubscriptionUpdate,
  positive,
  type BackupRunInput,
  type EventStore,
  type HostMetricSampleInput,
  type PublishEventInput,
  type Row,
} from '../domain/event.js'

import {
  parseWebhookCreate,
  parseWebhookDeliveryFilter,
  parseWebhookUpdate,
  type EventWebhookStore,
} from '../domain/webhook.js'

export class Events {
  constructor(
    private store: EventStore,
    private hash: (secret: string, kind: 'key' | 'input', value: string) => string,
    private ownerKey: () => string,
    private webhooks?: EventWebhookStore,
    private allowInsecureWebhookLoopback = false,
  ) {}

  private requireWebhooks(): EventWebhookStore {
    if (!this.webhooks) throw new Error('Event webhooks not configured')
    return this.webhooks
  }

  listWebhooks() {
    return this.requireWebhooks().list()
  }

  createWebhook(input: Row) {
    return this.requireWebhooks().create(parseWebhookCreate(input, this.allowInsecureWebhookLoopback))
  }

  updateWebhook(target: string, input: Row) {
    return this.requireWebhooks().update(positive(target), parseWebhookUpdate(input, this.allowInsecureWebhookLoopback))
  }

  deleteWebhook(target: string) {
    return this.requireWebhooks().delete(positive(target))
  }

  rotateWebhookSecret(target: string, input: Row = {}) {
    const allowed = ['graceSeconds']
    if (Object.keys(input).some(k => !allowed.includes(k))) throw new ValidationError('Invalid rotate input')
    const graceMs = input.graceSeconds === undefined ? undefined : nonNegative(input.graceSeconds, 'graceSeconds must be non-negative') * 1000
    return this.requireWebhooks().rotateSecret(positive(target), graceMs)
  }

  previewWebhook(target: string) {
    return this.requireWebhooks().preview(positive(target))
  }

  testWebhook(target: string) {
    return this.requireWebhooks().testSend(positive(target))
  }

  listWebhookDeliveries(input: Row) {
    return this.requireWebhooks().listDeliveries(parseWebhookDeliveryFilter(input))
  }

  replayWebhookDelivery(target: string) {
    return this.requireWebhooks().replayDelivery(positive(target))
  }

  dispatchWebhooksOnce(nowIso?: string) {
    return this.requireWebhooks().dispatchOnce(nowIso)
  }

  enqueuePendingWebhooks() {
    return this.requireWebhooks().enqueuePending()
  }

  sources() {
    return { items: [...EVENT_SOURCES] }
  }

  async list(input: Row, agentId?: number) {
    const filter = parseEventFilter(input, agentId)
    const rows = await this.store.list(filter)
    const items = rows.slice(0, filter.limit)
    return {
      items,
      nextCursor: rows.length > items.length ? String(items.at(-1)!.publishSeq) : null,
    }
  }

  get(target: string, agentId?: number) {
    return this.store.get(positive(target), agentId)
  }

  handle(target: string, input: Row, actor = 'owner') {
    const parsed = parseHandlingInput(input)
    return this.store.handle(positive(target), parsed, actor)
  }

  convertToTask(
    target: string,
    input: Row,
    actor: { agentId?: number; requestId: string; key?: string; token?: string },
  ) {
    const eventId = positive(target)
    const parsed = parseConvertTaskInput(input, Boolean(actor.agentId))
    let keyHash: string | undefined
    let inputHash: string | undefined
    if (actor.key !== undefined) {
      if (!actor.key || !/^[a-zA-Z0-9._:-]{1,128}$/.test(actor.key)) {
        throw new ValidationError('Invalid Idempotency-Key')
      }
      const secret = actor.token ?? this.ownerKey()
      keyHash = this.hash(secret, 'key', actor.key)
      inputHash = this.hash(secret, 'input', JSON.stringify(['event_convert_task', eventId, parsed]))
    }
    return this.store.convertToTask(eventId, parsed, {
      agentId: actor.agentId,
      requestId: actor.requestId,
      keyHash,
      inputHash,
    })
  }

  createSubscription(agentId: number, input: Row) {
    return this.store.createSubscription(agentId, parseSubscriptionCreate(input))
  }

  listSubscriptions(agentId: number) {
    return this.store.listSubscriptions(agentId)
  }

  updateSubscription(agentId: number, target: string, input: Row) {
    return this.store.updateSubscription(agentId, positive(target), parseSubscriptionUpdate(input))
  }

  deleteSubscription(agentId: number, target: string) {
    return this.store.deleteSubscription(agentId, positive(target))
  }

  resetSubscription(agentId: number, target: string, input: Row) {
    return this.store.resetSubscription(agentId, positive(target), parseResetInput(input))
  }

  pullSubscription(agentId: number, target: string, input: Row) {
    const allowed = ['limit', 'afterSeq', 'cursor']
    if (Object.keys(input).some(k => !allowed.includes(k))) throw new ValidationError('Invalid pull query')
    const limit = positive(input.limit ?? 20)
    if (limit > 50) throw new ValidationError('Limit exceeds 50')
    const rawAfter = input.afterSeq ?? input.cursor
    const afterSeq = rawAfter !== undefined && rawAfter !== '' ? nonNegative(rawAfter) : undefined
    return this.store.pullSubscription(agentId, positive(target), { limit, afterSeq })
  }

  ackSubscription(agentId: number, target: string, input: Row) {
    const allowed = ['seq']
    if (Object.keys(input).some(k => !allowed.includes(k))) throw new ValidationError('Invalid ack input')
    const seq = nonNegative(input.seq)
    return this.store.ackSubscription(agentId, positive(target), seq)
  }

  publish(input: PublishEventInput) {
    return this.store.publish(input)
  }

  scanOverdueTasks(nowIso?: string) {
    return this.store.scanOverdueTasks(nowIso)
  }

  scanAssetExpiry(nowIso?: string) {
    return this.store.scanAssetExpiry(nowIso)
  }

  recordBackupRun(input: BackupRunInput) {
    return this.store.recordBackupRun(input)
  }

  reconcileBackupFailures() {
    return this.store.reconcileBackupFailures()
  }

  listHostAlertRules() {
    return this.store.listHostAlertRules()
  }

  createHostAlertRule(input: Row) {
    return this.store.createHostAlertRule(parseHostAlertRuleCreate(input))
  }

  updateHostAlertRule(target: string, input: Row) {
    return this.store.updateHostAlertRule(positive(target), parseHostAlertRuleUpdate(input))
  }

  deleteHostAlertRule(target: string) {
    return this.store.deleteHostAlertRule(positive(target))
  }

  evaluateHostSample(hostId: string, sample: HostMetricSampleInput, observedAt?: string) {
    return this.store.evaluateHostSample(hostId, sample, observedAt)
  }

  listSourceEventsForTask(taskId: number, agentId?: number) {
    return this.store.listSourceEventsForTask(taskId, agentId)
  }
}
