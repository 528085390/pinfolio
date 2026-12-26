import { redactSecrets } from '../../../secrets/crypto.js'
import type { BackgroundJobDefinition } from '../../../shared/domain/scheduler.js'
import { check, config, object, type NotificationStore, type Transport } from '../domain/notifications.js'

export class Notifications {
  constructor(private store: NotificationStore, private transport: Transport, private clock = Date.now) {}

  list() { return this.store.list() }
  history(before: number, limit: number) { return this.store.history(before, limit) }
  remove(id: number) { return this.store.remove(id) }
  test(id: number) { return this.store.test(id) }

  async save(input: unknown, id?: number) {
    const { channel, target } = config(input)
    check(id || target)
    const sealed = target === undefined ? undefined : await this.transport.seal(channel.kind, target)
    return this.store.save(channel, sealed, id)
  }

  toggle(id: number, input: unknown) {
    object(input, ['enabled'])
    check(typeof input.enabled === 'boolean')
    return this.store.toggle(id, input.enabled)
  }

  job(): BackgroundJobDefinition {
    return { name: 'notification-delivery', intervalMs: 5000, run: async signal => {
      try {
        for (let n = 0; n < 20 && !signal.aborted; n++) {
          const task = await this.store.claim(this.clock())
          if (!task) break
          const { delivery, channel } = task
          const deadline = AbortSignal.timeout(channel.timeout * 1000)
          let failure: string | null = null
          try {
            await this.transport.send(task, AbortSignal.any([signal, deadline]))
          } catch {
            if (signal.aborted && !deadline.aborted) {
              await this.store.release(delivery)
              break
            }
            failure = deadline.aborted ? 'timeout' : 'delivery_failed'
          }
          const retry = failure && delivery.attempts <= channel.retries
          const due = retry ? this.clock() + 30000 * 2 ** (delivery.attempts - 1) : 0
          await this.store.finish(delivery, retry ? 'pending' : failure ? 'failed' : 'sent', due, failure)
        }
      } catch (error) {
        // 只保留队列错误首行，避免记录 SQL 详情、凭据及目标路径。
        const summary = redactSecrets(error instanceof Error ? error.message : error)
          .replace(/\b[a-z][a-z\d+.-]*:\/\/\S+/gi, '***').split(/[\r\n]/, 1)[0].slice(0, 200)
        throw new Error('Notification queue unavailable: ' + summary)
      }
    } }
  }
}
