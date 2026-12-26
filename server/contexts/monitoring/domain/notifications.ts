import { notificationEvents, type Channel, type Delivery } from '../../../../shared/notifications.js'

export type Target = { url: string } | { host: string; user: string; password: string; from: string; to: string }
export type Config = Omit<Channel, 'id'>
export type Message = Pick<Delivery, 'event' | 'monitorId'> & { key: string }
export type Task = { delivery: Delivery; message: Message; ciphertext: string; channel: Channel }
export interface NotificationStore {
  list(): Promise<Channel[]>
  save(c: Config, target?: string, id?: number): Promise<Channel | null>
  toggle(id: number, enabled: boolean): Promise<Channel | null>
  remove(id: number): Promise<boolean>
  test(id: number): Promise<Delivery | null>
  history(before: number, limit: number): Promise<Delivery[]>
  claim(now: number): Promise<Task | null>
  release(d: Delivery): Promise<void>
  finish(d: Delivery, status: Delivery['status'], due: number, error: string | null): Promise<void>
}
export interface Transport {
  seal(kind: Channel['kind'], input: unknown): Promise<string>
  send(task: Task, signal: AbortSignal): Promise<void>
}
export class InvalidNotification extends Error {}
export function check(ok: unknown): asserts ok {
  if (!ok) throw new InvalidNotification()
}
export function object(input: unknown, keys: string[]): asserts input is Record<string, unknown> {
  check(input && typeof input === 'object' && !Array.isArray(input)
    && Object.keys(input).every(k => keys.includes(k)))
}
export function integer(value: unknown, min: number, max: number): number {
  check(typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max)
  return value
}
export function config(input: unknown) {
  object(input, ['kind', 'events', 'enabled', 'gap', 'timeout', 'retries', 'target'])
  const { kind, events, enabled } = input
  check((kind === 'webhook' || kind === 'email') && typeof enabled === 'boolean')
  check(Array.isArray(events) && events.length && new Set(events).size === events.length
    && events.every(e => notificationEvents.includes(e)))
  const channel: Config = { kind, events, enabled, gap: integer(input.gap, 0, 86400),
    timeout: integer(input.timeout, 1, 30), retries: integer(input.retries, 0, 5) }
  return { channel, target: input.target }
}
