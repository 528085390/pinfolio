export const notificationEvents = ['down', 'recovered', 'missing', 'reported'] as const
export type AlertEvent = typeof notificationEvents[number]
export type Channel = {
  id: number
  kind: 'webhook' | 'email'
  enabled: boolean
  events: AlertEvent[]
  gap: number
  retries: number
  timeout: number
}
export type Delivery = {
  id: number
  channelId: number
  event: AlertEvent | 'test'
  monitorId: number | null
  attempts: number
  status: 'pending' | 'sending' | 'sent' | 'failed'
  started: number | null
  due: number
  lastError: string | null
}
