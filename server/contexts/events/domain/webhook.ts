import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { ValidationError } from '../../../shared/domain/errors.js'
import { ALL_SOURCE_NAMES, EVENT_SEVERITIES, cleanText, nonNegative, positive, sanitizeSummary, type Row } from './event.js'

export const WEBHOOK_SCHEMA_VERSION = 'event.v1'
export const WEBHOOK_REPLAY_WINDOW_SECONDS = 300
export const WEBHOOK_DEFAULT_ROTATION_GRACE_MS = 24 * 60 * 60 * 1000
export const WEBHOOK_MAX_ATTEMPTS = 5
export const WEBHOOK_RETRY_DELAYS_MS = [1_000, 5_000, 30_000, 120_000, 600_000] as const
export const WEBHOOK_DELIVERY_STATUSES = ['pending', 'in_flight', 'succeeded', 'failed', 'cancelled'] as const
export type WebhookDeliveryStatus = typeof WEBHOOK_DELIVERY_STATUSES[number]

export function generateWebhookSecret(): string {
  return 'pwh_' + randomBytes(32).toString('base64url')
}

export function secretFingerprint(secret: string): string {
  return 'sha256:' + createHash('sha256').update(secret, 'utf8').digest('hex').slice(0, 12)
}

export function computeSignatureHex(secret: string, timestamp: string | number, rawBody: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${rawBody}`, 'utf8').digest('hex')
}

export function signEventWebhook(rawBody: string, timestamp: number, secrets: string[]): string {
  const parts = [`t=${timestamp}`]
  for (const s of secrets) {
    if (!s) continue
    parts.push(`v1=${computeSignatureHex(s, timestamp, rawBody)}`)
  }
  return parts.join(',')
}

/**
 * 可复用的纯验签函数（使用 timingSafeEqual，默认 300s 防重放窗口）。
 * 兼容密钥轮换双签名头：`t=<unix_sec>,v1=<sig1>[,v1=<sigPrev>]`。
 */
export function verifyEventWebhookSignature(
  rawBody: string,
  headerValue: string,
  secret: string,
  opts: { nowSeconds?: number; toleranceSeconds?: number } = {},
): boolean {
  if (!headerValue || !secret) return false
  const parts = headerValue.split(',').map(p => p.trim()).filter(Boolean)
  let timestamp: number | null = null
  const sigs: string[] = []
  for (const part of parts) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const k = part.slice(0, eq)
    const v = part.slice(eq + 1)
    if (k === 't') {
      if (!/^\d{1,16}$/.test(v)) return false
      timestamp = Number(v)
    } else if (k === 'v1') {
      if (/^[0-9a-f]{64}$/i.test(v)) sigs.push(v.toLowerCase())
    }
  }
  if (timestamp === null || !Number.isSafeInteger(timestamp) || !sigs.length) return false
  const nowSec = opts.nowSeconds ?? Math.floor(Date.now() / 1000)
  const tolerance = opts.toleranceSeconds ?? WEBHOOK_REPLAY_WINDOW_SECONDS
  if (Math.abs(nowSec - timestamp) > tolerance) return false
  const expected = Buffer.from(computeSignatureHex(secret, timestamp, rawBody), 'hex')
  for (const candidateHex of sigs) {
    const candidate = Buffer.from(candidateHex, 'hex')
    if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) return true
  }
  return false
}

export function sanitizeWebhookError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? 'delivery failed')
  return sanitizeSummary(raw, 200) || 'delivery failed'
}

export function retryDelayMs(attemptNo: number): number {
  const idx = Math.max(0, Math.min(attemptNo - 1, WEBHOOK_RETRY_DELAYS_MS.length - 1))
  return WEBHOOK_RETRY_DELAYS_MS[idx]
}

export interface EventV1Payload {
  schemaVersion: typeof WEBHOOK_SCHEMA_VERSION
  eventId: number
  deliveryId: string
  type: string
  source: string
  severity: string
  occurredAt: string
  recordedAt: string
  summary: string
  resourceRef?: { kind: string; id: string }
}

/**
 * 构造最小安全 event.v1 载荷：
 * - 绝不包含便签正文、附件、邮件、目标 URL 或 token；
 * - 仅当 includeResourceRef=true 时附带最小 { kind, id }。
 */
export function buildEventV1Payload(
  event: {
    id: number
    type: string
    source: string
    severity: string
    occurredAt: string
    recordedAt: string
    summary: string
    resourceKind: string
    resourceId: string
  },
  deliveryId: string,
  includeResourceRef: boolean,
): EventV1Payload {
  const payload: EventV1Payload = {
    schemaVersion: WEBHOOK_SCHEMA_VERSION,
    eventId: event.id,
    deliveryId,
    type: event.type,
    source: event.source,
    severity: event.severity,
    occurredAt: event.occurredAt,
    recordedAt: event.recordedAt,
    summary: sanitizeSummary(event.summary, 240),
  }
  if (includeResourceRef) {
    payload.resourceRef = {
      kind: sanitizeSummary(event.resourceKind, 60),
      id: sanitizeSummary(event.resourceId, 120),
    }
  }
  return payload
}

export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  return h === '127.0.0.1' || h === '::1' || h === 'localhost'
}

export function isNonPublicIpLiteral(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (v4) {
    const [a, b, c] = [Number(v4[1]), Number(v4[2]), Number(v4[3])]
    const d = Number(v4[4])
    if (a > 255 || b > 255 || c > 255 || d > 255) return true
    return !(a > 0 && a < 224 && a !== 10 && a !== 127
      && !(a === 100 && b >= 64 && b <= 127)
      && !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31)
      && !(a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99)))
      && !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
      && !(a === 203 && b === 0 && c === 113) && h !== '168.63.129.16')
  }
  if (h.includes(':')) return true
  return false
}

export function validateWebhookUrl(raw: unknown, allowInsecureLoopback = false): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 2048 || /[\s\x00-\x1f\x7f\\#]/.test(raw)) {
    throw new ValidationError('Invalid webhook URL')
  }
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    throw new ValidationError('Invalid webhook URL')
  }
  if (u.username || u.password || u.port === '0') {
    throw new ValidationError('Webhook URL must not contain credentials or port 0')
  }
  const loopbackHttp = allowInsecureLoopback && u.protocol === 'http:' && isLoopbackHost(u.hostname)
  if (u.protocol !== 'https:' && !loopbackHttp) {
    throw new ValidationError('Webhook URL must use https://')
  }
  if (!allowInsecureLoopback && (isLoopbackHost(u.hostname) || isNonPublicIpLiteral(u.hostname))) {
    throw new ValidationError('Webhook URL must not target non-public address')
  }
  return u.toString()
}

function parseFilterArray(raw: unknown, allowed?: readonly string[], max = 20): string[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw) || raw.length > max) throw new ValidationError('Invalid webhook filter')
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim() || item.length > 100 || /\0/.test(item)) {
      throw new ValidationError('Invalid webhook filter item')
    }
    const v = item.trim()
    if (allowed && !allowed.includes(v)) throw new ValidationError('Unsupported webhook filter value')
    if (!out.includes(v)) out.push(v)
  }
  return out
}

export interface WebhookCreateInput {
  name: string
  url: string
  enabled: boolean
  sources: string[]
  types: string[]
  severities: string[]
  includeResourceRef: boolean
}

export interface WebhookUpdateInput {
  name?: string
  url?: string
  enabled?: boolean
  sources?: string[]
  types?: string[]
  severities?: string[]
  includeResourceRef?: boolean
}

export interface WebhookDeliveryFilter {
  subscriptionId?: number
  eventId?: number
  status?: WebhookDeliveryStatus
  limit: number
  cursor?: number
}

export function parseWebhookCreate(input: Row, allowInsecureLoopback = false): WebhookCreateInput {
  const allowed = ['name', 'url', 'enabled', 'sources', 'types', 'severities', 'includeResourceRef']
  if (Object.keys(input).some(k => !allowed.includes(k))) throw new ValidationError('Invalid webhook input')
  const name = cleanText(input.name, 80, true)
  const url = validateWebhookUrl(input.url, allowInsecureLoopback)
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
    throw new ValidationError('enabled must be boolean')
  }
  if (input.includeResourceRef !== undefined && typeof input.includeResourceRef !== 'boolean') {
    throw new ValidationError('includeResourceRef must be boolean')
  }
  return {
    name,
    url,
    enabled: input.enabled ?? false,
    sources: parseFilterArray(input.sources, ALL_SOURCE_NAMES),
    types: parseFilterArray(input.types),
    severities: parseFilterArray(input.severities, EVENT_SEVERITIES),
    includeResourceRef: input.includeResourceRef ?? false,
  }
}

export function parseWebhookUpdate(input: Row, allowInsecureLoopback = false): WebhookUpdateInput {
  const allowed = ['name', 'url', 'enabled', 'sources', 'types', 'severities', 'includeResourceRef']
  if (!Object.keys(input).length || Object.keys(input).some(k => !allowed.includes(k))) {
    throw new ValidationError('Invalid webhook update')
  }
  const out: WebhookUpdateInput = {}
  if ('name' in input) out.name = cleanText(input.name, 80, true)
  if ('url' in input) out.url = validateWebhookUrl(input.url, allowInsecureLoopback)
  if ('enabled' in input) {
    if (typeof input.enabled !== 'boolean') throw new ValidationError('enabled must be boolean')
    out.enabled = input.enabled
  }
  if ('sources' in input) out.sources = parseFilterArray(input.sources, ALL_SOURCE_NAMES)
  if ('types' in input) out.types = parseFilterArray(input.types)
  if ('severities' in input) out.severities = parseFilterArray(input.severities, EVENT_SEVERITIES)
  if ('includeResourceRef' in input) {
    if (typeof input.includeResourceRef !== 'boolean') throw new ValidationError('includeResourceRef must be boolean')
    out.includeResourceRef = input.includeResourceRef
  }
  return out
}

export function parseWebhookDeliveryFilter(input: Row): WebhookDeliveryFilter {
  const allowed = ['subscriptionId', 'eventId', 'status', 'limit', 'cursor']
  if (Object.keys(input).some(k => !allowed.includes(k))) throw new ValidationError('Invalid delivery filter')
  const limit = positive(input.limit ?? 20)
  if (limit > 50) throw new ValidationError('Limit exceeds 50')
  const out: WebhookDeliveryFilter = { limit }
  if (input.subscriptionId !== undefined && input.subscriptionId !== '') out.subscriptionId = positive(input.subscriptionId)
  if (input.eventId !== undefined && input.eventId !== '') out.eventId = positive(input.eventId)
  if (input.status !== undefined && input.status !== '') {
    const st = String(input.status)
    if (!(WEBHOOK_DELIVERY_STATUSES as readonly string[]).includes(st)) throw new ValidationError('Invalid delivery status')
    out.status = st as WebhookDeliveryStatus
  }
  if (input.cursor !== undefined && input.cursor !== '') out.cursor = nonNegative(input.cursor)
  return out
}

export interface EventWebhookStore {
  list(): Promise<Row[]>
  create(input: WebhookCreateInput): Promise<{ subscription: Row; secret: string }>
  update(id: number, input: WebhookUpdateInput): Promise<Row>
  delete(id: number): Promise<boolean>
  rotateSecret(id: number, graceMs?: number): Promise<{ subscription: Row; secret: string; prevSecretExpiresAt: string }>
  preview(id: number): Promise<Row>
  testSend(id: number): Promise<Row>
  listDeliveries(filter: WebhookDeliveryFilter): Promise<{ items: Row[]; nextCursor: string | null }>
  replayDelivery(id: number): Promise<Row>
  enqueuePending(): Promise<number>
  dispatchOnce(nowIso?: string): Promise<{ enqueued: number; attempted: number; succeeded: number; retried: number; failed: number; skippedDisabled: number }>
}
