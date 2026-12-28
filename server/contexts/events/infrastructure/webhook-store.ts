import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { Agent, buildConnector, fetch as undiciFetch } from 'undici'
import type { QueryExecutor, UnitOfWork } from '../../../shared/domain/unit-of-work.js'
import { ConflictError, NotFoundError } from '../../../shared/domain/errors.js'
import { decryptText, encryptText } from '../../../secrets/crypto.js'
import { publicAddress } from '../../monitoring/infrastructure/notification-transport.js'
import {
  WEBHOOK_DEFAULT_ROTATION_GRACE_MS,
  WEBHOOK_MAX_ATTEMPTS,
  WEBHOOK_SCHEMA_VERSION,
  buildEventV1Payload,
  generateWebhookSecret,
  isLoopbackHost,
  retryDelayMs,
  sanitizeWebhookError,
  secretFingerprint,
  signEventWebhook,
  validateWebhookUrl,
  type EventWebhookStore,
  type WebhookCreateInput,
  type WebhookDeliveryFilter,
  type WebhookUpdateInput,
} from '../domain/webhook.js'
import type { Row } from '../domain/event.js'

type Value = string | number | boolean | null
type Statement = { sql: string; args: Value[] }
type Rows = readonly Row[]
type Steps<T> = Generator<Statement, T, Rows>

const q = (sql: string, ...args: Value[]): Statement => ({ sql, args })
const iso = (v: unknown) => v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString()
const num = (v: unknown) => Number(v)
const jsonArr = (v: unknown): string[] => {
  if (Array.isArray(v)) return v.map(String)
  if (typeof v === 'string') {
    try {
      const p = JSON.parse(v)
      if (Array.isArray(p)) return p.map(String)
    } catch { /* ignore */ }
  }
  return []
}

function matchesFilter(ev: Row, sources: string[], types: string[], severities: string[]): boolean {
  if (sources.length && !sources.includes(String(ev.source))) return false
  if (types.length && !types.includes(String(ev.type))) return false
  if (severities.length && !severities.includes(String(ev.severity))) return false
  return true
}

function presentSubscription(row: Row): Row {
  return {
    id: num(row.id),
    name: String(row.name),
    url: String(row.url),
    enabled: Boolean(row.enabled),
    sources: jsonArr(row.sources_json),
    types: jsonArr(row.types_json),
    severities: jsonArr(row.severities_json),
    includeResourceRef: Boolean(row.include_resource_ref),
    secretFingerprint: String(row.secret_fingerprint),
    prevSecretExpiresAt: row.prev_secret_expires_at ? iso(row.prev_secret_expires_at) : null,
    lastDispatchedSeq: num(row.last_dispatched_seq ?? 0),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  }
}

function presentDelivery(row: Row): Row {
  return {
    id: num(row.id),
    subscriptionId: num(row.subscription_id),
    eventId: num(row.event_id),
    deliveryKey: String(row.delivery_key),
    attemptNo: num(row.attempt_no ?? 0),
    maxAttempts: num(row.max_attempts ?? WEBHOOK_MAX_ATTEMPTS),
    status: String(row.status),
    nextAttemptAt: iso(row.next_attempt_at),
    leasedUntil: row.leased_until ? iso(row.leased_until) : null,
    lastHttpStatus: row.last_http_status == null ? null : num(row.last_http_status),
    lastError: String(row.last_error ?? ''),
    isReplay: Boolean(row.is_replay),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  }
}

function activeSecrets(sub: Row, key: Buffer, nowMs: number): string[] {
  const secrets = [decryptText(String(sub.secret_enc), key)]
  if (sub.prev_secret_enc && sub.prev_secret_expires_at) {
    const exp = Date.parse(iso(sub.prev_secret_expires_at))
    if (Number.isFinite(exp) && exp > nowMs) {
      secrets.push(decryptText(String(sub.prev_secret_enc), key))
    }
  }
  return secrets
}

type HostLookupFn = (hostname: string) => Promise<Array<{ address: string }>>

export async function assertSafeDestination(
  url: string,
  allowInsecureLoopback: boolean,
  lookupHost: HostLookupFn = host => lookup(host, { all: true, verbatim: true }),
): Promise<string> {
  const validated = validateWebhookUrl(url, allowInsecureLoopback)
  const u = new URL(validated)
  const host = u.hostname.replace(/^\[|\]$/g, '')
  if (allowInsecureLoopback && isLoopbackHost(host)) {
    if (isIP(host)) return host
    return '127.0.0.1'
  }
  if (isIP(host)) {
    if (!publicAddress(host)) throw new Error('Blocked non-public destination IP')
    return host
  }
  const results = await lookupHost(host)
  if (!results.length) throw new Error('Destination host did not resolve')
  for (const r of results) {
    if (!publicAddress(r.address)) throw new Error('Blocked non-public destination IP')
  }
  return results[0]!.address
}

async function postWebhook(
  url: string,
  rawBody: string,
  headers: Record<string, string>,
  opts: { allowInsecureLoopback: boolean; timeoutMs: number; lookupHost?: HostLookupFn },
): Promise<{ ok: boolean; status: number | null; durationMs: number; error: string }> {
  const start = Date.now()
  let dispatcher: Agent | null = null
  try {
    const pinnedIp = await assertSafeDestination(url, opts.allowInsecureLoopback, opts.lookupHost)
    const connect = buildConnector({ timeout: opts.timeoutMs })
    // 固定已校验 IP 到真实 TCP/TLS 连接，保留原域名用于 Host 头、TLS SNI 与证书校验（消除 DNS rebinding TOCTOU）
    dispatcher = new Agent({
      connect(connectOpts, cb) {
        connect({ ...connectOpts, hostname: pinnedIp }, cb)
      },
    })
    const res = await undiciFetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...headers,
      },
      body: rawBody,
      redirect: 'error',
      signal: AbortSignal.timeout(opts.timeoutMs),
      dispatcher,
    })
    const ok = res.status >= 200 && res.status < 300
    try { await res.body?.cancel() } catch { /* ignore */ }
    return {
      ok,
      status: res.status,
      durationMs: Date.now() - start,
      error: ok ? '' : `HTTP ${res.status}`,
    }
  } catch (err) {
    return {
      ok: false,
      status: null,
      durationMs: Date.now() - start,
      error: sanitizeWebhookError(err),
    }
  } finally {
    if (dispatcher) void dispatcher.destroy().catch(() => {})
  }
}

export interface EventWebhookOptions {
  getKey: () => Buffer
  allowInsecureLoopback?: boolean
  timeoutMs?: number
  leaseMs?: number
  lookupHost?: HostLookupFn
}

function makeWebhookStore(
  run: <T>(steps: Steps<T>, write: boolean) => Promise<T>,
  pg: boolean,
  opts: EventWebhookOptions,
): EventWebhookStore {
  const allowInsecureLoopback = opts.allowInsecureLoopback === true
  const timeoutMs = opts.timeoutMs ?? 10_000
  const leaseMs = opts.leaseMs ?? 30_000

  function* enqueuePendingGen(): Steps<number> {
    const subs = yield q(
      'SELECT * FROM event_webhook_subscriptions WHERE enabled=? ORDER BY id ASC',
      pg ? true : 1,
    )
    let enqueued = 0
    const nowStr = new Date().toISOString()
    for (const sub of subs) {
      const subId = num(sub.id)
      let lastSeq = num(sub.last_dispatched_seq ?? 0)
      const sources = jsonArr(sub.sources_json)
      const types = jsonArr(sub.types_json)
      const severities = jsonArr(sub.severities_json)
      const events = yield q(
        'SELECT * FROM domain_events WHERE publish_seq > ? ORDER BY publish_seq ASC LIMIT 100',
        lastSeq,
      )
      if (!events.length) continue
      for (const ev of events) {
        const seq = num(ev.publish_seq)
        if (seq > lastSeq) lastSeq = seq
        if (!matchesFilter(ev, sources, types, severities)) continue
        const evId = num(ev.id)
        const deliveryKey = `sub:${subId}:ev:${evId}`
        const ins = yield q(
          `INSERT INTO event_webhook_deliveries(subscription_id,event_id,delivery_key,attempt_no,max_attempts,status,next_attempt_at,leased_until,last_http_status,last_error,is_replay,created_at,updated_at)
           VALUES (?,?,?,0,?,'pending',?,NULL,NULL,'',?,?,?)
           ON CONFLICT(delivery_key) DO NOTHING RETURNING id`,
          subId, evId, deliveryKey, WEBHOOK_MAX_ATTEMPTS, nowStr, pg ? false : 0, nowStr, nowStr,
        )
        if (ins.length) enqueued++
      }
      yield q(
        'UPDATE event_webhook_subscriptions SET last_dispatched_seq=?, updated_at=? WHERE id=?',
        lastSeq, nowStr, subId,
      )
    }
    return enqueued
  }

  return {
    list: () => run((function* (): Steps<Row[]> {
      const rows = yield q('SELECT * FROM event_webhook_subscriptions ORDER BY id DESC')
      return rows.map(presentSubscription)
    })(), false),

    create: (input: WebhookCreateInput) => run((function* (): Steps<{ subscription: Row; secret: string }> {
      const nowStr = new Date().toISOString()
      const [state] = yield q('SELECT last_seq FROM event_publish_state WHERE id=1')
      const startSeq = num(state?.last_seq ?? 0)
      const secret = generateWebhookSecret()
      const secretEnc = encryptText(secret, opts.getKey())
      const fp = secretFingerprint(secret)
      const [row] = yield q(
        `INSERT INTO event_webhook_subscriptions(name,url,enabled,sources_json,types_json,severities_json,include_resource_ref,secret_enc,secret_fingerprint,prev_secret_enc,prev_secret_expires_at,last_dispatched_seq,created_at,updated_at)
         VALUES (?,?,?,${pg ? '?::jsonb' : '?'},${pg ? '?::jsonb' : '?'},${pg ? '?::jsonb' : '?'},?,?,?,NULL,NULL,?,?,?) RETURNING *`,
        input.name,
        input.url,
        pg ? input.enabled : Number(input.enabled),
        JSON.stringify(input.sources),
        JSON.stringify(input.types),
        JSON.stringify(input.severities),
        pg ? input.includeResourceRef : Number(input.includeResourceRef),
        secretEnc,
        fp,
        startSeq,
        nowStr,
        nowStr,
      )
      return { subscription: presentSubscription(row), secret }
    })(), true),

    update: (id: number, input: WebhookUpdateInput) => run((function* (): Steps<Row> {
      const [cur] = yield q('SELECT * FROM event_webhook_subscriptions WHERE id=?', id)
      if (!cur) throw new NotFoundError('Webhook subscription unavailable')
      const nowStr = new Date().toISOString()
      const wasEnabled = Boolean(cur.enabled)
      const nextEnabled = input.enabled ?? wasEnabled
      let lastDispatchedSeq = num(cur.last_dispatched_seq ?? 0)
      if (!wasEnabled && nextEnabled) {
        const [state] = yield q('SELECT last_seq FROM event_publish_state WHERE id=1')
        lastDispatchedSeq = num(state?.last_seq ?? 0)
      }
      const [row] = yield q(
        `UPDATE event_webhook_subscriptions
         SET name=?, url=?, enabled=?, sources_json=${pg ? '?::jsonb' : '?'}, types_json=${pg ? '?::jsonb' : '?'}, severities_json=${pg ? '?::jsonb' : '?'},
             include_resource_ref=?, last_dispatched_seq=?, updated_at=?
         WHERE id=? RETURNING *`,
        input.name ?? String(cur.name),
        input.url ?? String(cur.url),
        pg ? nextEnabled : Number(nextEnabled),
        JSON.stringify(input.sources ?? jsonArr(cur.sources_json)),
        JSON.stringify(input.types ?? jsonArr(cur.types_json)),
        JSON.stringify(input.severities ?? jsonArr(cur.severities_json)),
        pg ? (input.includeResourceRef ?? Boolean(cur.include_resource_ref)) : Number(input.includeResourceRef ?? Boolean(cur.include_resource_ref)),
        lastDispatchedSeq,
        nowStr,
        id,
      )
      if (wasEnabled && !nextEnabled) {
        // 禁用即停：未发出的 pending 立即置为 cancelled；in_flight 保留原状态可见
        yield q(
          `UPDATE event_webhook_deliveries SET status='cancelled', leased_until=NULL, updated_at=?
           WHERE subscription_id=? AND status='pending'`,
          nowStr, id,
        )
      }
      return presentSubscription(row)
    })(), true),

    delete: (id: number) => run((function* (): Steps<boolean> {
      const rows = yield q('DELETE FROM event_webhook_subscriptions WHERE id=? RETURNING id', id)
      return rows.length > 0
    })(), true),

    rotateSecret: (id: number, graceMs = WEBHOOK_DEFAULT_ROTATION_GRACE_MS) => run((function* (): Steps<{ subscription: Row; secret: string; prevSecretExpiresAt: string }> {
      const [cur] = yield q('SELECT * FROM event_webhook_subscriptions WHERE id=?', id)
      if (!cur) throw new NotFoundError('Webhook subscription unavailable')
      const nowMs = Date.now()
      const nowStr = new Date(nowMs).toISOString()
      const prevExpires = new Date(nowMs + Math.max(0, graceMs)).toISOString()
      const nextSecret = generateWebhookSecret()
      const nextEnc = encryptText(nextSecret, opts.getKey())
      const nextFp = secretFingerprint(nextSecret)
      const [row] = yield q(
        `UPDATE event_webhook_subscriptions
         SET prev_secret_enc=secret_enc, prev_secret_expires_at=?, secret_enc=?, secret_fingerprint=?, updated_at=?
         WHERE id=? RETURNING *`,
        prevExpires, nextEnc, nextFp, nowStr, id,
      )
      return {
        subscription: presentSubscription(row),
        secret: nextSecret,
        prevSecretExpiresAt: prevExpires,
      }
    })(), true),

    preview: (id: number) => run((function* (): Steps<Row> {
      const [sub] = yield q('SELECT * FROM event_webhook_subscriptions WHERE id=?', id)
      if (!sub) throw new NotFoundError('Webhook subscription unavailable')
      const nowMs = Date.now()
      const nowStr = new Date(nowMs).toISOString()
      const ts = Math.floor(nowMs / 1000)
      const payload = buildEventV1Payload({
        id: 0,
        type: 'monitor.incident.opened',
        source: 'monitor',
        severity: 'warning',
        occurredAt: nowStr,
        recordedAt: nowStr,
        summary: 'Preview event payload (synthetic)',
        resourceKind: 'monitor',
        resourceId: '0',
      }, 'preview-0', Boolean(sub.include_resource_ref))
      const rawBody = JSON.stringify(payload)
      const secrets = activeSecrets(sub, opts.getKey(), nowMs)
      return {
        schemaVersion: WEBHOOK_SCHEMA_VERSION,
        headers: {
          'X-Pinfolio-Event-Schema': WEBHOOK_SCHEMA_VERSION,
          'X-Pinfolio-Event-Id': String(payload.eventId),
          'X-Pinfolio-Delivery-Id': payload.deliveryId,
          'X-Pinfolio-Timestamp': String(ts),
          'X-Pinfolio-Signature': signEventWebhook(rawBody, ts, secrets),
        },
        payload,
      }
    })(), false),

    async testSend(id: number): Promise<Row> {
      const sub = await run((function* (): Steps<Row> {
        const [row] = yield q('SELECT * FROM event_webhook_subscriptions WHERE id=?', id)
        if (!row) throw new NotFoundError('Webhook subscription unavailable')
        return row
      })(), false)
      const nowMs = Date.now()
      const nowStr = new Date(nowMs).toISOString()
      const ts = Math.floor(nowMs / 1000)
      const payload = buildEventV1Payload({
        id: 0,
        type: 'webhook.test',
        source: 'system',
        severity: 'info',
        occurredAt: nowStr,
        recordedAt: nowStr,
        summary: 'Pinfolio event.v1 webhook test delivery',
        resourceKind: 'webhook',
        resourceId: String(num(sub.id)),
      }, `test-${num(sub.id)}-${ts}`, Boolean(sub.include_resource_ref))
      const rawBody = JSON.stringify(payload)
      const secrets = activeSecrets(sub, opts.getKey(), nowMs)
      const res = await postWebhook(String(sub.url), rawBody, {
        'X-Pinfolio-Event-Schema': WEBHOOK_SCHEMA_VERSION,
        'X-Pinfolio-Event-Id': '0',
        'X-Pinfolio-Delivery-Id': payload.deliveryId,
        'X-Pinfolio-Timestamp': String(ts),
        'X-Pinfolio-Signature': signEventWebhook(rawBody, ts, secrets),
      }, { allowInsecureLoopback, timeoutMs, lookupHost: opts.lookupHost })
      return {
        ok: res.ok,
        statusCode: res.status,
        durationMs: res.durationMs,
        ...(res.error ? { error: res.error } : {}),
      }
    },

    listDeliveries: (filter: WebhookDeliveryFilter) => run((function* (): Steps<{ items: Row[]; nextCursor: string | null }> {
      const where: string[] = ['1=1']
      const args: Value[] = []
      if (filter.subscriptionId) { where.push('subscription_id=?'); args.push(filter.subscriptionId) }
      if (filter.eventId) { where.push('event_id=?'); args.push(filter.eventId) }
      if (filter.status) { where.push('status=?'); args.push(filter.status) }
      if (filter.cursor) { where.push('id<?'); args.push(filter.cursor) }
      const rows = yield q(
        `SELECT * FROM event_webhook_deliveries WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`,
        ...args,
        filter.limit + 1,
      )
      const items = rows.slice(0, filter.limit).map(presentDelivery)
      return {
        items,
        nextCursor: rows.length > items.length ? String(items.at(-1)!.id) : null,
      }
    })(), false),

    replayDelivery: (id: number) => run((function* (): Steps<Row> {
      const [orig] = yield q('SELECT * FROM event_webhook_deliveries WHERE id=?', id)
      if (!orig) throw new NotFoundError('Webhook delivery unavailable')
      const subId = num(orig.subscription_id)
      const evId = num(orig.event_id)
      const [sub] = yield q('SELECT * FROM event_webhook_subscriptions WHERE id=?', subId)
      if (!sub) throw new NotFoundError('Webhook subscription unavailable')
      if (!Boolean(sub.enabled)) {
        throw new ConflictError('Cannot replay delivery for disabled webhook subscription')
      }
      const [cnt] = yield q(
        'SELECT COUNT(*) AS n FROM event_webhook_deliveries WHERE subscription_id=? AND event_id=?',
        subId, evId,
      )
      const seq = num(cnt?.n ?? 1)
      const nowStr = new Date().toISOString()
      const deliveryKey = `sub:${subId}:ev:${evId}:replay:${seq}`
      const [row] = yield q(
        `INSERT INTO event_webhook_deliveries(subscription_id,event_id,delivery_key,attempt_no,max_attempts,status,next_attempt_at,leased_until,last_http_status,last_error,is_replay,created_at,updated_at)
         VALUES (?,?,?,0,?,'pending',?,NULL,NULL,'',?,?,?) RETURNING *`,
        subId, evId, deliveryKey, WEBHOOK_MAX_ATTEMPTS, nowStr, pg ? true : 1, nowStr, nowStr,
      )
      return presentDelivery(row)
    })(), true),

    enqueuePending: () => run(enqueuePendingGen(), true),

    async dispatchOnce(nowIsoStr?: string) {
      const enqueued = await run(enqueuePendingGen(), true)
      const nowMs = nowIsoStr ? Date.parse(nowIsoStr) : Date.now()
      const nowStr = new Date(nowMs).toISOString()
      const leaseUntil = new Date(nowMs + leaseMs).toISOString()

      const claimed = await run((function* (): Steps<Row[]> {
        const lockClause = pg ? ' FOR UPDATE OF d SKIP LOCKED' : ''
        const due = yield q(
          `SELECT d.*, s.url AS sub_url, s.enabled AS sub_enabled, s.include_resource_ref AS sub_include_ref,
                  s.secret_enc AS sub_secret_enc, s.prev_secret_enc AS sub_prev_secret_enc, s.prev_secret_expires_at AS sub_prev_secret_expires_at,
                  e.type AS ev_type, e.source AS ev_source, e.severity AS ev_severity,
                  e.occurred_at AS ev_occurred_at, e.recorded_at AS ev_recorded_at,
                  e.summary AS ev_summary, e.resource_kind AS ev_resource_kind, e.resource_id AS ev_resource_id
           FROM event_webhook_deliveries d
           JOIN event_webhook_subscriptions s ON s.id = d.subscription_id
           JOIN domain_events e ON e.id = d.event_id
           WHERE (d.status='pending' AND d.next_attempt_at <= ?)
              OR (d.status='in_flight' AND d.leased_until IS NOT NULL AND d.leased_until <= ?)
           ORDER BY d.id ASC LIMIT 20${lockClause}`,
          nowStr, nowStr,
        )
        const work: Row[] = []
        for (const r of due) {
          if (!Boolean(r.sub_enabled)) {
            if (String(r.status) === 'pending') {
              yield q(
                "UPDATE event_webhook_deliveries SET status='cancelled', leased_until=NULL, updated_at=? WHERE id=?",
                nowStr, num(r.id),
              )
            }
            continue
          }
          const [upd] = yield q(
            `UPDATE event_webhook_deliveries
             SET status='in_flight', attempt_no=attempt_no+1, leased_until=?, updated_at=?
             WHERE id=?
               AND ((status='pending' AND next_attempt_at <= ?) OR (status='in_flight' AND leased_until IS NOT NULL AND leased_until <= ?))
             RETURNING id, attempt_no`,
            leaseUntil, nowStr, num(r.id), nowStr, nowStr,
          )
          if (upd) work.push({ ...r, attempt_no: num(upd.attempt_no) })
        }
        return work
      })(), true)

      let attempted = 0
      let succeeded = 0
      let retried = 0
      let failed = 0
      let skippedDisabled = 0

      for (const item of claimed) {
        // 发送前二次确认未被禁用
        const [fresh] = await run((function* (): Steps<Rows> {
          return yield q('SELECT enabled FROM event_webhook_subscriptions WHERE id=?', num(item.subscription_id))
        })(), false)
        if (!fresh || !Boolean(fresh.enabled)) {
          skippedDisabled++
          await run((function* () {
            yield q(
              "UPDATE event_webhook_deliveries SET status='cancelled', leased_until=NULL, updated_at=? WHERE id=?",
              new Date().toISOString(), num(item.id),
            )
          })(), true)
          continue
        }

        attempted++
        const deliveryId = String(item.delivery_key)
        const payload = buildEventV1Payload({
          id: num(item.event_id),
          type: String(item.ev_type),
          source: String(item.ev_source),
          severity: String(item.ev_severity),
          occurredAt: iso(item.ev_occurred_at),
          recordedAt: iso(item.ev_recorded_at),
          summary: String(item.ev_summary),
          resourceKind: String(item.ev_resource_kind),
          resourceId: String(item.ev_resource_id),
        }, deliveryId, Boolean(item.sub_include_ref))
        const rawBody = JSON.stringify(payload)
        const ts = Math.floor(Date.now() / 1000)
        const secrets = activeSecrets({
          secret_enc: item.sub_secret_enc,
          prev_secret_enc: item.sub_prev_secret_enc,
          prev_secret_expires_at: item.sub_prev_secret_expires_at,
        }, opts.getKey(), Date.now())

        const res = await postWebhook(String(item.sub_url), rawBody, {
          'X-Pinfolio-Event-Schema': WEBHOOK_SCHEMA_VERSION,
          'X-Pinfolio-Event-Id': String(payload.eventId),
          'X-Pinfolio-Delivery-Id': deliveryId,
          'X-Pinfolio-Timestamp': String(ts),
          'X-Pinfolio-Signature': signEventWebhook(rawBody, ts, secrets),
        }, { allowInsecureLoopback, timeoutMs, lookupHost: opts.lookupHost })

        const finishedStr = new Date().toISOString()
        const attemptNo = num(item.attempt_no)
        const maxAttempts = num(item.max_attempts ?? WEBHOOK_MAX_ATTEMPTS)
        if (res.ok) {
          succeeded++
          await run((function* () {
            yield q(
              `UPDATE event_webhook_deliveries
               SET status='succeeded', leased_until=NULL, last_http_status=?, last_error='', updated_at=?
               WHERE id=?`,
              res.status, finishedStr, num(item.id),
            )
          })(), true)
        } else if (attemptNo < maxAttempts) {
          retried++
          const nextAt = new Date(Date.now() + retryDelayMs(attemptNo)).toISOString()
          await run((function* () {
            yield q(
              `UPDATE event_webhook_deliveries
               SET status='pending', next_attempt_at=?, leased_until=NULL, last_http_status=?, last_error=?, updated_at=?
               WHERE id=?`,
              nextAt, res.status, res.error, finishedStr, num(item.id),
            )
          })(), true)
        } else {
          failed++
          await run((function* () {
            yield q(
              `UPDATE event_webhook_deliveries
               SET status='failed', leased_until=NULL, last_http_status=?, last_error=?, updated_at=?
               WHERE id=?`,
              res.status, res.error, finishedStr, num(item.id),
            )
          })(), true)
        }
      }

      return { enqueued, attempted, succeeded, retried, failed, skippedDisabled }
    },
  }
}

export function sqliteEventWebhooks(
  exec: (sql: string, args: Value[]) => Rows,
  transaction: <T>(fn: () => T) => T,
  opts: EventWebhookOptions,
): EventWebhookStore {
  return makeWebhookStore(async (steps, write) => {
    const run = () => {
      let step = steps.next()
      while (!step.done) step = steps.next(exec(step.value.sql, step.value.args))
      return step.value
    }
    return write ? transaction(run) : run()
  }, false, opts)
}

export function pgEventWebhooks(
  uow: UnitOfWork & QueryExecutor,
  opts: EventWebhookOptions,
): EventWebhookStore {
  return makeWebhookStore((steps, write) => {
    const run = async () => {
      let step = steps.next()
      while (!step.done) {
        let i = 0
        step = steps.next((await uow.query(step.value.sql.replace(/\?/g, () => '$' + ++i), step.value.args)).rows)
      }
      return step.value
    }
    return write ? uow.withTransaction(run) : run()
  }, true, opts)
}
