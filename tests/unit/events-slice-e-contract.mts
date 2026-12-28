import assert from 'node:assert/strict'
import { createServer, type IncomingMessage } from 'node:http'
import type { Hono } from 'hono'
import type { Events } from '../../server/contexts/events/application/events.js'
import {
  WEBHOOK_SCHEMA_VERSION,
  validateWebhookUrl,
  verifyEventWebhookSignature,
} from '../../server/contexts/events/domain/webhook.js'
import { assertSafeDestination } from '../../server/contexts/events/infrastructure/webhook-store.js'

interface ReceivedReq {
  headers: Record<string, string>
  rawBody: string
  parsed: Record<string, any>
}

export interface SliceEHooks {
  events: Events
  createAsset: (name: string, expiresAt: string, status?: string) => Promise<number>
  updateAssetExpiry: (id: number, expiresAt: string) => Promise<void>
  advanceDuePending: (subscriptionId: number) => Promise<void>
  expirePrevSecret: (subscriptionId: number) => Promise<void>
  setExpiredInFlight: (deliveryId: number) => Promise<void>
  getSecretCount: () => Promise<number>
  legacyCheck: () => Promise<void>
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8')
}

export async function sliceEContract(app: Hono, hooks: SliceEHooks) {
  const received: ReceivedReq[] = []
  let failNext = true
  let mode: 'ok' | 'redirect' | 'fail-once' = 'fail-once'

  const mock = createServer(async (req, res) => {
    const rawBody = await readBody(req)
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === 'string') headers[k.toLowerCase()] = v
    }
    received.push({ headers, rawBody, parsed: JSON.parse(rawBody || '{}') })
    if (mode === 'redirect') {
      res.writeHead(302, { Location: 'https://example.com/blocked' })
      res.end()
      return
    }
    if (mode === 'fail-once' && failNext) {
      failNext = false
      res.writeHead(500, { 'Content-Type': 'text/plain' })
      res.end('temporary failure')
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('{"ok":true}')
  })

  await new Promise<void>(resolve => mock.listen(0, '127.0.0.1', resolve))
  const port = (mock.address() as { port: number }).port
  const mockUrl = `http://127.0.0.1:${port}/hook`

  try {
    // Owner setup
    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'slice-e-owner-password-123' }),
    })
    assert.equal(setupRes.status, 200)
    const cookie = setupRes.headers.get('set-cookie')?.split(';')[0] ?? ''
    assert.ok(cookie)

    const ownerJson = async (method: string, path: string, body?: unknown, expected?: number) => {
      const res = await app.request(path, {
        method,
        headers: {
          cookie,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
      const text = await res.text()
      if (expected !== undefined) {
        assert.equal(res.status, expected, `${method} ${path} expected ${expected}, got ${res.status}: ${text}`)
      }
      return { status: res.status, data: text ? JSON.parse(text) : null }
    }

    // Create restricted Agent token with events:read + assets:read (no backup/host access, no management access)
    const { data: agentCreated } = await ownerJson('POST', '/api/auth/agents', {
      name: 'slice-e-agent',
      scopes: ['events:read', 'assets:read'],
      expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    }, 201)
    const agentToken = agentCreated.token as string
    assert.ok(agentToken)

    const agentReq = (method: string, path: string, body?: unknown) => app.request(path, {
      method,
      headers: {
        authorization: `Bearer ${agentToken}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })

    // 1. All 5 sources supported
    const { data: sourcesData } = await ownerJson('GET', '/api/events/sources', undefined, 200)
    assert.equal(sourcesData.items.length, 5)
    for (const s of sourcesData.items) assert.equal(s.supported, true)

    // 2. Agent blocked (403) on ALL webhook and host-alert-rule management endpoints
    for (const [m, p, b] of [
      ['GET', '/api/events/webhooks', undefined],
      ['POST', '/api/events/webhooks', { name: 'x', url: 'https://example.com/h' }],
      ['GET', '/api/events/webhook-deliveries', undefined],
      ['GET', '/api/events/host-alert-rules', undefined],
      ['POST', '/api/events/host-alert-rules', { hostId: 'h1', metric: 'cpu_pct', threshold: 90, recoverThreshold: 80 }],
    ] as const) {
      const r = await agentReq(m, p, b)
      assert.equal(r.status, 403, `Agent must get 403 on ${m} ${p}`)
    }

    // 3. New event source: backup.failed (idempotent per run_key, redacted summary, owner-only)
    const b1 = await hooks.events.recordBackupRun({
      runKey: 'run-fail-1',
      trigger: 'scheduled',
      status: 'failed',
      errorSummary: 'failed with token=pfa_1234567890123456789012345678901234567890123',
    })
    assert.equal(b1.eventCreated, true)
    const b1Again = await hooks.events.reconcileBackupFailures()
    assert.equal(b1Again.created, 0)
    const b2 = await hooks.events.recordBackupRun({
      runKey: 'run-fail-2',
      trigger: 'manual',
      status: 'failed',
      errorSummary: 'disk full',
    })
    assert.equal(b2.eventCreated, true)
    const { data: backupEvs } = await ownerJson('GET', '/api/events?source=backup', undefined, 200)
    assert.equal(backupEvs.items.length, 2)
    assert.ok(!JSON.stringify(backupEvs.items).includes('pfa_123456'))

    // Agent cannot see backup events
    const agentBackup = await (await agentReq('GET', '/api/agent/events?source=backup')).json()
    assert.equal(agentBackup.items.length, 0)

    // 4. New event source: asset.expiring / asset.expired (deadline_revision, ignores retired & empty)
    const today = new Date()
    const in5Days = new Date(today.getTime() + 5 * 86_400_000).toISOString().slice(0, 10)
    const in60Days = new Date(today.getTime() + 60 * 86_400_000).toISOString().slice(0, 10)
    const assetA = await hooks.createAsset('Domain A', in5Days, 'active')
    await hooks.createAsset('Retired Domain', in5Days, 'retired')
    await hooks.createAsset('No Expiry', '', 'active')

    const scan1 = await hooks.events.scanAssetExpiry(today.toISOString())
    assert.equal(scan1.created, 1)
    // Re-scan same revision -> 0 created
    const scan2 = await hooks.events.scanAssetExpiry(today.toISOString())
    assert.equal(scan2.created, 0)
    // Renew/extend beyond 30d increments deadline_revision -> no new event
    await hooks.updateAssetExpiry(assetA, in60Days)
    const scan3 = await hooks.events.scanAssetExpiry(today.toISOString())
    assert.equal(scan3.created, 0)
    // Move back into 5d on new revision -> emits new event for r3!
    await hooks.updateAssetExpiry(assetA, in5Days)
    const scan4 = await hooks.events.scanAssetExpiry(today.toISOString())
    assert.equal(scan4.created, 1)

    // Agent with assets:read CAN see asset events
    const agentAsset = await (await agentReq('GET', '/api/agent/events?source=asset')).json()
    assert.equal(agentAsset.items.length, 2)

    // 5. New event source: host.metric.alert.opened / closed (no rules -> zero fabricated alerts)
    const noRule = await hooks.events.evaluateHostSample('node-a', { cpu_pct: 99, mem_pct: 99 })
    assert.equal(noRule.opened, 0)
    assert.equal(noRule.closed, 0)

    const { data: rule } = await ownerJson('POST', '/api/events/host-alert-rules', {
      hostId: 'node-a',
      metric: 'cpu_pct',
      operator: 'gte',
      threshold: 90,
      recoverThreshold: 80,
      consecutiveSamples: 1,
      severity: 'critical',
      enabled: true,
    }, 201)
    assert.equal(rule.enabled, true)

    const open1 = await hooks.events.evaluateHostSample('node-a', { cpu_pct: 95 })
    assert.equal(open1.opened, 1)
    // Continuous breach does not duplicate opened
    const open2 = await hooks.events.evaluateHostSample('node-a', { cpu_pct: 97 })
    assert.equal(open2.opened, 0)
    // Drop to 85 (above recoverThreshold 80) stays open
    const mid = await hooks.events.evaluateHostSample('node-a', { cpu_pct: 85 })
    assert.equal(mid.closed, 0)
    // Drop to 75 (<= 80) closes episode
    const close1 = await hooks.events.evaluateHostSample('node-a', { cpu_pct: 75 })
    assert.equal(close1.closed, 1)
    // Breach again opens a NEW episodeId
    const open3 = await hooks.events.evaluateHostSample('node-a', { cpu_pct: 92 })
    assert.equal(open3.opened, 1)

    const { data: hostEvs } = await ownerJson('GET', '/api/events?source=host', undefined, 200)
    assert.equal(hostEvs.items.length, 3)
    const openedEps = hostEvs.items.filter((e: any) => e.type === 'host.metric.alert.opened').map((e: any) => e.payload.episodeId)
    assert.equal(new Set(openedEps).size, 2)

    // Agent cannot see host events
    const agentHost = await (await agentReq('GET', '/api/agent/events?source=host')).json()
    assert.equal(agentHost.items.length, 0)

    // 6. Webhook SSRF/HTTPS validation (production defaults: allowInsecureLoopback = false)
    for (const badUrl of [
      'https://user:pass@example.com/hook',
      'http://example.com/hook',
      'https://127.0.0.1/hook',
      'https://[::1]/hook',
      'https://169.254.169.254/latest',
      'https://100.64.0.1/hook',
      'https://192.168.1.1/hook',
    ]) {
      assert.throws(() => validateWebhookUrl(badUrl, false), `Must reject ${badUrl}`)
    }
    await assert.rejects(
      () => assertSafeDestination('https://rebind.example/hook', false, async () => [{ address: '192.168.1.10' }]),
      /non-public/,
    )
    await assert.rejects(
      () => assertSafeDestination('https://meta.example/hook', false, async () => [{ address: '169.254.169.254' }]),
      /non-public/,
    )
    await ownerJson('POST', '/api/events/webhooks', { name: 'bad-http', url: 'https://user:pass@example.com/hook' }, 400)

    // Create minimal-payload webhook (disabled by default)
    const { data: whCreated } = await ownerJson('POST', '/api/events/webhooks', {
      name: 'mock-hook',
      url: mockUrl,
      includeResourceRef: false,
    }, 201)
    assert.equal(whCreated.subscription.enabled, false)
    const subId = whCreated.subscription.id as number
    const secret1 = whCreated.secret as string
    assert.ok(secret1.startsWith('pwh_'))
    // Secret is never echoed in GET
    const { data: whList } = await ownerJson('GET', '/api/events/webhooks', undefined, 200)
    assert.ok(!JSON.stringify(whList).includes(secret1))

    // Test redirect rejection
    mode = 'redirect'
    const { data: testRedir } = await ownerJson('POST', `/api/events/webhooks/${subId}/test`, {}, 200)
    assert.equal(testRedir.ok, false)

    // Enable webhook (must NOT backfill historical events)
    mode = 'fail-once'
    failNext = true
    received.length = 0
    await ownerJson('PATCH', `/api/events/webhooks/${subId}`, { enabled: true }, 200)
    const noBackfill = await hooks.events.dispatchWebhooksOnce()
    assert.equal(noBackfill.enqueued, 0)

    // Publish one event with secret-like text
    const pub = await hooks.events.publish({
      type: 'monitor.incident.opened',
      source: 'monitor',
      sourceKey: 'slice-e:wh:1',
      resourceKind: 'monitor',
      resourceId: '42',
      occurredAt: new Date().toISOString(),
      severity: 'warning',
      summary: 'Monitor down secret=supersecret https://private.internal/tok',
      payload: { secret: 'must-not-leak', url: 'https://internal.local' },
    })

    // First attempt -> HTTP 500 -> scheduled retry
    const d1 = await hooks.events.dispatchWebhooksOnce()
    assert.equal(d1.enqueued, 1)
    assert.equal(d1.retried, 1)
    assert.equal(received.length, 1)

    // Verify minimal payload (no resourceRef when false, no secret/url leaked)
    const first = received[0]!
    assert.equal(first.parsed.schemaVersion, WEBHOOK_SCHEMA_VERSION)
    assert.equal(first.parsed.eventId, pub.id)
    assert.equal('resourceRef' in first.parsed, false)
    assert.ok(!first.rawBody.includes('must-not-leak'))
    assert.ok(!first.rawBody.includes('supersecret'))
    assert.ok(!first.rawBody.includes('internal.local'))
    assert.equal(verifyEventWebhookSignature(first.rawBody, first.headers['x-pinfolio-signature']!, secret1), true)

    // Rotate secret -> dual-signature grace period
    const { data: rotated } = await ownerJson('POST', `/api/events/webhooks/${subId}/rotate-secret`, { graceSeconds: 3600 }, 200)
    const secret2 = rotated.secret as string
    assert.notEqual(secret2, secret1)

    // Advance next_attempt_at and retry -> HTTP 200 with DUAL valid signatures!
    await hooks.advanceDuePending(subId)
    const d2 = await hooks.events.dispatchWebhooksOnce()
    assert.equal(d2.succeeded, 1)
    assert.equal(received.length, 2)
    const second = received[1]!
    const sigHeader = second.headers['x-pinfolio-signature']!
    assert.equal((sigHeader.match(/v1=/g) ?? []).length, 2)
    assert.equal(verifyEventWebhookSignature(second.rawBody, sigHeader, secret1), true)
    assert.equal(verifyEventWebhookSignature(second.rawBody, sigHeader, secret2), true)
    assert.equal(verifyEventWebhookSignature(second.rawBody, sigHeader, 'wrong-secret'), false)

    // Replay delivery (same eventId, no new domain_events row)
    const { data: beforeEvs } = await ownerJson('GET', '/api/events?limit=50', undefined, 200)
    const { data: dels } = await ownerJson('GET', `/api/events/webhook-deliveries?subscriptionId=${subId}`, undefined, 200)
    assert.equal(dels.items.length, 1)
    const origDelId = dels.items[0].id as number

    await ownerJson('POST', `/api/events/webhook-deliveries/${origDelId}/replay`, {}, 201)
    const d3 = await hooks.events.dispatchWebhooksOnce()
    assert.equal(d3.succeeded, 1)
    assert.equal(received.length, 3)
    assert.equal(received[2]!.parsed.eventId, pub.id)
    assert.equal(new Set(received.map(r => r.parsed.eventId)).size, 1)
    const { data: afterEvs } = await ownerJson('GET', '/api/events?limit=50', undefined, 200)
    assert.equal(afterEvs.items.length, beforeEvs.items.length)

    // Turn on includeResourceRef and verify it appears
    await ownerJson('PATCH', `/api/events/webhooks/${subId}`, { includeResourceRef: true }, 200)
    const { data: preview } = await ownerJson('POST', `/api/events/webhooks/${subId}/preview`, {}, 200)
    assert.deepEqual(preview.payload.resourceRef, { kind: 'monitor', id: '0' })

    // Disable subscription: cancels pending, stops new deliveries, replay -> 409
    await hooks.events.publish({
      type: 'monitor.incident.opened',
      source: 'monitor',
      sourceKey: 'slice-e:wh:2',
      resourceKind: 'monitor',
      resourceId: '42',
      occurredAt: new Date().toISOString(),
      severity: 'info',
      summary: 'Pending before disable',
      payload: {},
    })
    await hooks.events.enqueuePendingWebhooks()
    await ownerJson('PATCH', `/api/events/webhooks/${subId}`, { enabled: false }, 200)
    const { data: pendingAfterDisable } = await ownerJson('GET', `/api/events/webhook-deliveries?subscriptionId=${subId}&status=cancelled`, undefined, 200)
    assert.equal(pendingAfterDisable.items.length, 1)
    const replayDisabled = await ownerJson('POST', `/api/events/webhook-deliveries/${origDelId}/replay`, {})
    assert.equal(replayDisabled.status, 409)

    await hooks.events.publish({
      type: 'monitor.incident.opened',
      source: 'monitor',
      sourceKey: 'slice-e:wh:3',
      resourceKind: 'monitor',
      resourceId: '42',
      occurredAt: new Date().toISOString(),
      severity: 'info',
      summary: 'After disable',
      payload: {},
    })
    const sentBefore = received.length
    const dAfter = await hooks.events.dispatchWebhooksOnce()
    assert.equal(dAfter.enqueued, 0)
    assert.equal(dAfter.attempted, 0)
    assert.equal(received.length, sentBefore)

    // Legacy notification table check
    await hooks.legacyCheck()
    assert.ok((await hooks.getSecretCount()) >= 1)

    // P2-2: Expire prev_secret_expires_at -> single v1= signature only (old secret rejected)
    await ownerJson('PATCH', `/api/events/webhooks/${subId}`, { enabled: true }, 200)
    await hooks.expirePrevSecret(subId)
    mode = 'ok'
    const sentBeforeExp = received.length
    await hooks.events.publish({
      type: 'monitor.incident.opened',
      source: 'monitor',
      sourceKey: 'slice-e:wh:prev-expired',
      resourceKind: 'monitor',
      resourceId: '42',
      occurredAt: new Date().toISOString(),
      severity: 'info',
      summary: 'After prev secret expired',
      payload: {},
    })
    const dExp = await hooks.events.dispatchWebhooksOnce()
    assert.equal(dExp.succeeded, 1)
    assert.equal(received.length, sentBeforeExp + 1)
    const expReq = received.at(-1)!
    assert.equal((expReq.headers['x-pinfolio-signature']!.match(/v1=/g) ?? []).length, 1)
    assert.equal(verifyEventWebhookSignature(expReq.rawBody, expReq.headers['x-pinfolio-signature']!, secret2), true)
    assert.equal(verifyEventWebhookSignature(expReq.rawBody, expReq.headers['x-pinfolio-signature']!, secret1), false)

    // P2-1: Concurrent dual workers racing on the SAME expired in_flight delivery -> ONLY 1 HTTP POST
    const { data: delsForRace } = await ownerJson('GET', `/api/events/webhook-deliveries?subscriptionId=${subId}&limit=1`, undefined, 200)
    const raceDelId = delsForRace.items[0].id as number
    await hooks.setExpiredInFlight(raceDelId)
    const sentBeforeRace = received.length
    const [raceA, raceB] = await Promise.all([
      hooks.events.dispatchWebhooksOnce(),
      hooks.events.dispatchWebhooksOnce(),
    ])
    assert.equal(raceA.attempted + raceB.attempted, 1, 'Only one worker may claim expired in_flight row')
    assert.equal(received.length, sentBeforeRace + 1)

    // P2-2: Exhaust max_attempts on persistent 500 -> status = 'failed' and redacted lastError
    await ownerJson('PATCH', `/api/events/webhooks/${subId}`, { enabled: false }, 200)
    mode = 'fail-once'
    failNext = true
    const { data: whFail } = await ownerJson('POST', '/api/events/webhooks', {
      name: 'exhaust-hook',
      url: mockUrl,
      enabled: true,
    }, 201)
    const failSubId = whFail.subscription.id as number
    await hooks.events.publish({
      type: 'monitor.incident.opened',
      source: 'monitor',
      sourceKey: 'slice-e:wh:exhaust',
      resourceKind: 'monitor',
      resourceId: '42',
      occurredAt: new Date().toISOString(),
      severity: 'warning',
      summary: 'Exhaust attempts',
      payload: {},
    })
    for (let i = 0; i < 5; i++) {
      failNext = true
      await hooks.advanceDuePending(failSubId)
      await hooks.events.dispatchWebhooksOnce()
    }
    const { data: failDels } = await ownerJson('GET', `/api/events/webhook-deliveries?subscriptionId=${failSubId}`, undefined, 200)
    assert.equal(failDels.items.length, 1)
    assert.equal(failDels.items[0].status, 'failed')
    assert.equal(failDels.items[0].attemptNo, 5)
    assert.ok(String(failDels.items[0].lastError).includes('500'))
    assert.ok(!String(failDels.items[0].lastError).includes('pwh_'))
  } finally {
    await new Promise<void>(resolve => mock.close(() => resolve()))
  }
}
