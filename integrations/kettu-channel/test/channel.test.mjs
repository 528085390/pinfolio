import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { channel, harness, sampleProof, sampleToken, scopes } from './fake.mjs'

const execFileAsync = promisify(execFile)
const ok = data => ({ status: 200, body: JSON.stringify(data) })
const prepareScript = new URL('../prepare.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')

function createMock(options = {}) {
  let lease = null
  const receipts = new Map()
  let hasItems = options.hasItems ?? true

  const h = harness(async (path, init) => {
    if (h.intercept) {
      const custom = await h.intercept(path, init)
      if (custom !== undefined) return custom
    }
    if (path === 'capabilities') return ok({ scopes: options.scopes ?? scopes })
    if (path === 'queue/available?limit=1') {
      return ok({
        items: hasItems ? [{ id: options.taskId ?? 1, version: 1, queueState: 'queued' }] : [],
        nextCursor: null,
      })
    }
    const key = init.headers['Idempotency-Key']
    const payload = init.body ? JSON.parse(init.body) : null
    const until = () => new Date(Date.now() + 60000).toISOString()
    if (path === 'operation') return ok(receipts.get(key) ?? { state: 'unconfirmed' })
    if (path === 'queue/claim') {
      lease = {
        taskId: payload.taskId,
        attemptId: 7,
        fencingEpoch: 2,
        taskVersion: 2,
        version: 1,
        leaseUntil: until(),
        operationId: payload.operationId,
      }
      receipts.set(key, { state: 'committed', action: 'queue_claim', ...lease, attemptState: 'leased' })
      return ok({ ...lease, leaseProof: sampleProof })
    }
    if (path.startsWith('tasks/')) {
      return ok({
        id: Number(path.split('/')[1]),
        version: 2,
        queueEnabled: true,
        queueFencingEpoch: 2,
        status: 'doing',
        blocked: false,
        assigneeKind: 'agent',
        title: h.taskTitle,
        description: h.description,
      })
    }
    if (path === 'queue/attempts/7') {
      return ok({ ...lease, id: 7, state: h.attemptState })
    }
    if (path.endsWith('/heartbeat')) {
      if (payload.version !== lease.version || payload.taskVersion !== lease.taskVersion ||
          payload.fencingEpoch !== lease.fencingEpoch || payload.leaseProof !== sampleProof) {
        return { status: 409, body: '{}' }
      }
      if (payload.kettu || payload.externalRunId) {
        return { status: 400, body: '{"error":"unexpected kettu metadata"}' }
      }
      lease.version++
      lease.leaseUntil = until()
      return ok({ ...lease, state: 'running', lastHeartbeat: new Date().toISOString() })
    }
    if (path === 'notes') {
      receipts.set(key, { state: 'committed', action: 'note_create', id: 42 })
      if (h.dropNote) throw new Error('network lost')
      return { status: 201, body: JSON.stringify({ id: 42 }) }
    }
    if (path.endsWith('/submit')) {
      if (payload.leaseProof !== sampleProof || payload.version !== lease.version) return { status: 409, body: '{}' }
      const out = { ...lease, status: 'in_review', state: 'submitted', resultNoteId: payload.resultNoteId }
      receipts.set(key, { state: 'committed', action: 'queue_submit', ...out, attemptState: 'submitted' })
      return ok(out)
    }
    if (path.endsWith('/fail')) {
      if (payload.leaseProof !== sampleProof || payload.version !== lease.version) return { status: 409, body: '{}' }
      const out = { ...lease, state: 'failed', requeued: false }
      receipts.set(key, { state: 'committed', action: 'queue_fail', ...out, attemptState: 'failed' })
      return ok(out)
    }
    return { status: 404, body: '{}' }
  }, options)

  h.setHasItems = v => { hasItems = v }
  h.getLease = () => lease
  return h
}

test('manifest declares minimal permissions and safe per-Bot connection schema', () => {
  const manifest = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'))
  assert.equal(manifest.$schema, 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json')
  assert.equal(manifest.name, 'pinfolio-channel')
  assert.equal(manifest.version, '0.1.0')
  const ext = manifest.extensions['sh.kettu']
  assert.deepEqual(ext.permissions, ['bots.bridge', 'network:pinfolio.invalid'])
  assert.equal(ext.script, './sh.kettu/main.js')
  assert.equal(ext.botChannels.length, 1)
  const ch = ext.botChannels[0]
  assert.equal(ch.id, channel)
  assert.deepEqual(ch.capabilities, { direct: false, group: true, pairing: false, replyModes: ['full'] })
  assert.equal(ch.replyReview, false)
  assert.equal(ch.sharedApp, undefined)
  assert.equal(ch.proactiveSend, undefined)
  assert.equal(ch.outboundFiles, undefined)
  assert.equal(ch.roles[0].id, 'pinfolio-queue')
  assert.equal(ch.roles[0].default, 'ask')
  assert.deepEqual(ch.roles[0].choices, ['ignore', 'ask'])
  assert.equal(ch.connection.ownerIdentity, 'connection')
  const tokenField = ch.connection.fields.find(f => f.key === 'token')
  const workerField = ch.connection.fields.find(f => f.key === 'worker')
  assert.equal(tokenField.type, 'secret')
  assert.equal(tokenField.required, true)
  assert.equal(tokenField.default, undefined)
  assert.equal(workerField.default, 'kettu-channel')
  assert.equal(ext.views[0].kind, 'page')
  assert.equal(ext.views[0].page, true)
})

test('manifest botChannels texts and counts stay within Kettu 0.2.1 limits', () => {
  // Mirrors Kettu 0.2.1 src/shared/plugin-bot-channels.ts PLUGIN_BOT_CHANNEL_LIMITS
  const limits = {
    channels: 8,
    title: 80,
    description: 300,
    shortLabel: 8,
    howToAsk: 120,
    connectionFields: 8,
    noun: 40,
    help: 300,
  }
  const assertWithin = (value, max, label) => {
    if (typeof value === 'string') {
      assert.ok(value.length > 0, `${label} must be non-empty`)
      assert.ok(value.length <= max, `${label} JS length ${value.length} > ${max}`)
      const cp = [...value].length
      assert.ok(cp <= max, `${label} code point length ${cp} > ${max}`)
      return
    }
    assert.ok(value && typeof value === 'object' && !Array.isArray(value), `${label} must be string or locale map`)
    const entries = Object.entries(value)
    assert.ok(entries.length > 0, `${label} locale map must be non-empty`)
    for (const [lang, text] of entries) {
      assert.equal(typeof text, 'string', `${label}.${lang} must be string`)
      assertWithin(text, max, `${label}.${lang}`)
    }
  }

  const manifest = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'))
  const ext = manifest.extensions['sh.kettu']
  assert.deepEqual(ext.permissions, ['bots.bridge', 'network:pinfolio.invalid'])
  assert.ok(ext.botChannels.length >= 1 && ext.botChannels.length <= limits.channels)
  assertWithin(ext.description, limits.description, 'extensions["sh.kettu"].description')

  const ch = ext.botChannels[0]
  assert.deepEqual(ch.capabilities, { direct: false, group: true, pairing: false, replyModes: ['full'] })
  assert.equal(ch.roles.length, 1)
  assert.equal(ch.roles[0].id, 'pinfolio-queue')
  assert.equal(ch.roles[0].default, 'ask')
  assert.deepEqual(ch.roles[0].choices, ['ignore', 'ask'])
  assert.ok(ch.connection.fields.length <= limits.connectionFields)

  assertWithin(ch.shortLabel, limits.shortLabel, 'botChannels[0].shortLabel')
  assertWithin(ch.title, limits.title, 'botChannels[0].title')
  assertWithin(ch.description, limits.description, 'botChannels[0].description')
  assertWithin(ch.howToAsk, limits.howToAsk, 'botChannels[0].howToAsk')
  assertWithin(ch.connection.noun, limits.noun, 'botChannels[0].connection.noun')
  assertWithin(ch.connection.help, limits.help, 'botChannels[0].connection.help')
})

test('prepare.mjs pins HTTPS origin and rejects invalid origins', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pf-ch-prep-'))
  try {
    const out = join(root, 'pkg')
    await execFileAsync(process.execPath, [prepareScript, 'https://pinfolio.raylx.top', out])
    const pkgManifest = readFileSync(join(out, 'plugin.json'), 'utf8')
    const pkgMain = readFileSync(join(out, 'sh.kettu/main.js'), 'utf8')
    assert.ok(pkgManifest.includes('network:pinfolio.raylx.top'))
    assert.ok(!pkgManifest.includes('pinfolio.invalid'))
    assert.ok(pkgMain.includes("const ORIGIN = 'https://pinfolio.raylx.top'"))
    assert.ok(!pkgMain.includes('pinfolio.invalid'))
    assert.ok(existsSync(join(out, 'README.md')))
    assert.ok(existsSync(join(out, 'README.zh.md')))

    // Rejects overwriting an existing folder
    await assert.rejects(execFileAsync(process.execPath, [prepareScript, 'https://pinfolio.raylx.top', out]))

    const badOrigins = [
      'http://pinfolio.raylx.top',
      'https://pinfolio.raylx.top/',
      'https://pinfolio.raylx.top/api',
      'https://pinfolio.raylx.top?x=1',
      'https://pinfolio.raylx.top:8443',
      'https://user:pass@pinfolio.raylx.top',
      'https://127.0.0.1',
      'https://pinfolio.invalid',
      'https://*.raylx.top',
      'https://Pinfolio.Raylx.top',
    ]
    for (const [i, bad] of badOrigins.entries()) {
      await assert.rejects(
        execFileAsync(process.execPath, [prepareScript, bad, join(root, 'bad-' + i)]),
        'expected reject for ' + bad,
      )
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('botChannel.test validates connection/credentials and returns deterministic identity', async () => {
  const h = createMock({ worker: '' })
  const res = await h.testConn()
  assert.equal(res.ok, true)
  assert.equal(res.identity.id, 'pinfolio-channel:conn-1')
  assert.ok(res.identity.label.includes('@helper'))

  assert.equal((await h.testConn(null)).ok, false)

  h.creds.token = 'bad-token'
  assert.equal((await h.testConn()).ok, false)

  h.creds.token = sampleToken
  h.creds.worker = 'invalid worker!'
  assert.equal((await h.testConn()).ok, false)
  h.verify()
})

test('start reads credentials, defaults worker, and empty queue triggers zero inbound calls', async () => {
  const h = createMock({ hasItems: false, worker: '' })
  await h.start()
  assert.equal(h.state.mode, 'auto')
  assert.equal(h.state.status, 'idle')
  assert.equal(h.state.connections['conn-1'].workerId, 'kettu-channel')
  assert.equal(h.state.candidates, '0')
  assert.equal(h.inbounds.length, 0)
  assert.equal(h.statuses.at(-1).state, 'connected')
  assert.equal(h.timers.length, 1)
  assert.equal(h.timers[0].delay, 60000)
  await h.view()
  h.verify()
})

test('claim persists dispatch_intent before bots.inbound with exact PoC parameters and completes done reply', async () => {
  const h = createMock()
  h.taskTitle = 'Audit weekly report generation across services with a long title for clipping verification'
  await h.start()

  assert.equal(h.inbounds.length, 1)
  const { phaseAtCall, payload } = h.inbounds[0]
  assert.equal(phaseAtCall, 'dispatch_intent')
  assert.equal(payload.channel, channel)
  assert.equal(payload.connection, 'conn-1')
  assert.equal(payload.chatId, 'pinfolio-queue')
  assert.equal(payload.isDirect, false)
  assert.equal(payload.role, 'pinfolio-queue')
  assert.equal(payload.senderId, 'pinfolio')
  assert.equal(payload.senderLabel, 'Pinfolio')
  const op = h.state.active.operationId
  assert.match(op, /^pc-1-[0-9a-f]+-[0-9a-f]{13}$/)
  assert.doesNotMatch(op.slice(3), /[sk]/i)
  assert.equal(payload.deliveryId, op)
  assert.equal(payload.messageId, op)
  assert.equal(payload.dedupId, 'pf:' + op)
  assert.equal(payload.key, 'pf-1-' + op)
  assert.ok(payload.keyTitle.length <= 120)
  assert.ok(payload.keyTitle.startsWith('Pinfolio #1 · '))
  assert.ok(payload.keyTitle.endsWith(' · ' + op))
  const ref = 'Task: 1 · Attempt: 7 · ' + op
  assert.ok(payload.text.includes('[Pinfolio ' + ref + ']'))
  assert.ok(payload.text.includes('≤ 3000'))
  assert.ok(!payload.text.includes(sampleProof))
  assert.ok(!payload.text.includes(sampleToken))

  // Heartbeat did not fake kettu metadata or externalRunId
  const hbCall = h.calls.find(c => c.path.endsWith('/heartbeat'))
  assert.ok(hbCall)
  assert.equal(hbCall.body.checkpointRef, op)
  assert.equal(hbCall.body.externalRunId, undefined)
  assert.equal(hbCall.body.kettu, undefined)

  // Intermediate waiting_user renews lease
  await h.reply({ payload: { status: 'waiting_user', body: 'Need approval' } })
  assert.equal(h.state.status, 'waiting_user')
  assert.equal(h.state.active.lastReplyStatus, 'waiting_user')

  // Unrelated / mismatched replies are ignored
  await h.reply({ connection: 'other-conn', payload: { status: 'done', body: 'evil' } })
  await h.reply({ deliveryId: 'wrong-op', payload: { status: 'done', body: 'evil' } })
  assert.equal(h.state.active.phase, 'tracking')

  // Done reply with multiline text and lost note response recovers via original idempotency key
  h.dropNote = true
  await h.reply({ payload: { status: 'done', body: 'Line 1: all green\nLine 2: evidence tests/ok.mjs' } })
  assert.equal(h.state.status, 'in_review')
  assert.equal(h.state.active, null)
  assert.equal(h.state.history.length, 1)

  const noteCall = h.calls.find(c => c.path === 'notes')
  const submitCall = h.calls.find(c => c.path.endsWith('/submit'))
  const opLookup = h.calls.find(c => c.path === 'operation' && c.key === noteCall.key)
  assert.ok(noteCall)
  assert.ok(submitCall)
  assert.ok(opLookup)
  assert.notEqual(noteCall.key, submitCall.key)
  assert.ok(noteCall.body.content.includes(ref))
  assert.ok(submitCall.body.summary.includes(ref))
  assert.doesNotMatch(noteCall.body.content, /#\d+/)
  assert.ok(noteCall.body.content.includes(h.state.history[0].taskTitle))
  assert.ok(noteCall.body.content.includes('Line 1: all green\nLine 2: evidence tests/ok.mjs'))
  assert.ok(noteCall.body.content.includes('Session/Request ID: unavailable'))
  assert.ok(!noteCall.body.content.includes('kettu://'))
  assert.equal(submitCall.body.resultNoteId, 42)
  assert.ok(!submitCall.body.summary.includes('kettu://'))

  // Duplicate late reply after completion is ignored
  await h.reply({ payload: { status: 'done', body: 'duplicate' } })
  assert.equal(h.calls.filter(c => c.path === 'notes').length, 1)

  await h.view()
  await h.view('en-US')
  h.verify()
})

test('failed reply calls queue_fail with retryClass none', async () => {
  const h = createMock()
  await h.start()
  await h.reply({ payload: { status: 'failed', body: 'Could not run' } })
  assert.equal(h.state.status, 'failed')
  assert.equal(h.state.active, null)
  const failCall = h.calls.find(c => c.path.endsWith('/fail'))
  assert.ok(failCall)
  assert.equal(failCall.body.retryClass, 'none')
  assert.equal(failCall.body.failureCode, 'kettu_channel_failed')
  h.verify()
})

test('empty, truncated, and secret-bearing replies halt auto-submission', async () => {
  const badReplies = [
    ['empty', '   '],
    ['marker', 'Report content... (truncated)'],
    ['len_1200', 'a'.repeat(1198) + '…'],
    ['len_3800', 'b'.repeat(3800)],
    ['secret_token', 'Leaked ' + sampleToken],
    ['secret_proof', 'Leaked ' + sampleProof],
    ['secret_generic', 'password=supersecret'],
  ]
  for (const [name, body] of badReplies) {
    const h = createMock()
    await h.start()
    await h.reply({ payload: { status: 'done', body } })
    assert.equal(h.state.status, 'unknown', 'expected unknown for ' + name)
    assert.equal(h.state.mode, 'paused', 'expected paused for ' + name)
    assert.ok(!h.calls.some(c => c.path === 'notes' || c.path.endsWith('/submit')), 'should not submit for ' + name)
    await h.view()
    h.verify()
  }
})

test('non-routed inbound (including accepted:true) halts without blind replay and ignored shows targeted notice', async () => {
  const outcomes = [
    [{ accepted: false, action: 'ignored', reason: 'Waiting for owner to let this group in' }, 'inbound_ignored'],
    [{ accepted: true, action: 'ignored', reason: 'Waiting for owner to let this group in' }, 'inbound_ignored'],
    [{ accepted: false, action: 'deduped' }, 'inbound_deduped'],
    [{ accepted: true, action: 'paired' }, 'inbound_rejected'],
    [{ accepted: true, action: 'command' }, 'inbound_rejected'],
    ['throw', 'inbound_error'],
  ]
  for (const [outcome, expectedError] of outcomes) {
    const h = createMock()
    h.inboundHandler = () => {
      if (outcome === 'throw') throw new Error(sampleToken)
      return outcome
    }
    await h.start()
    assert.equal(h.state.status, 'unknown')
    assert.equal(h.state.mode, 'paused')
    assert.equal(h.state.error, expectedError)
    assert.equal(h.inbounds.length, 1)
    assert.equal(h.timers.length, 0)
    if (expectedError === 'inbound_ignored') {
      assert.equal(h.state.active.lastReason, 'Waiting for owner to let this group in')
      const zhPage = JSON.stringify(await h.view('zh-CN'))
      const enPage = JSON.stringify(await h.view('en-US'))
      assert.ok(zhPage.includes('设置 › 入口'))
      assert.ok(zhPage.includes('pinfolio-queue'))
      assert.ok(zhPage.includes('Waiting for owner to let this group in'))
      assert.ok(enPage.includes('Settings > Entries'))
      assert.ok(enPage.includes('pinfolio-queue'))
      assert.ok(enPage.includes('Waiting for owner to let this group in'))
    }
    h.verify()
  }

  // Unsafe reason containing credentials or path is dropped before storage/display
  const hs = createMock()
  hs.inboundHandler = () => ({ accepted: false, action: 'ignored', reason: 'Denied token=' + sampleToken + ' /etc/passwd' })
  await hs.start()
  assert.equal(hs.state.error, 'inbound_ignored')
  assert.equal(hs.state.active.lastReason, null)
  assert.ok(!JSON.stringify(await hs.view('zh-CN')).includes('/etc/passwd'))
  hs.verify()
})

test('submit lost response and 409 enter unknown, then check reconciles committed receipt to in_review', async () => {
  for (const mode of ['lost', '409']) {
    const h = createMock()
    let submittedLease = null
    let receiptReady = false
    let submitKey = null
    h.intercept = (path, init) => {
      if (path.endsWith('/submit')) {
        submitKey = init.headers['Idempotency-Key']
        submittedLease = h.getLease()
        if (mode === '409') {
          receiptReady = true
          return { status: 409, body: '{}' }
        }
        receiptReady = false
        throw new Error('network lost')
      }
      if (path === 'operation' && submitKey && init.headers['Idempotency-Key'] === submitKey) {
        if (!receiptReady) return ok({ state: 'unconfirmed' })
        return ok({
          state: 'committed',
          action: 'queue_submit',
          ...submittedLease,
          attemptState: 'submitted',
          status: 'in_review',
          resultNoteId: 42,
        })
      }
    }
    await h.start()
    await h.reply({ payload: { status: 'done', body: 'All checks green: server/app.ts' } })
    assert.equal(h.state.status, 'unknown', 'expected unknown for submit ' + mode)
    assert.equal(h.state.active.phase, 'submit')
    assert.equal(h.state.error, mode === '409' ? 'http_409' : 'unconfirmed')

    const page = JSON.stringify(await h.view('zh-CN'))
    assert.ok(page.includes('对账（可清理已完成的本地锁）'))

    receiptReady = true
    await h.action('check')
    assert.equal(h.state.status, 'in_review', 'expected reconcile finish for submit ' + mode)
    assert.equal(h.state.active, null)
    assert.equal(h.state.error, null)
    assert.equal(h.state.history.length, 1)
    assert.equal(h.state.history[0].phase, 'in_review')
    h.verify()
  }
})

test('error handling for 401, 403, missing_scopes, offline, redirect, and claim 409', async () => {
  for (const [code, expectedErr, expectedMode] of [
    [401, 'http_401', 'paused'],
    [403, 'http_403', 'paused'],
    ['missing_scopes', 'missing_scopes', 'paused'],
    ['offline', 'offline', 'auto'],
    ['redirect', 'redirect', 'paused'],
  ]) {
    const h = createMock()
    h.intercept = path => {
      if (code === 'offline') throw new Error(sampleToken)
      if (code === 'redirect') return { status: 302, url: 'https://evil.test' }
      if (code === 'missing_scopes' && path === 'capabilities') return ok({ scopes: ['tasks:read'] })
      if (typeof code === 'number') return { status: code, body: sampleToken }
    }
    await h.start()
    assert.equal(h.state.error, expectedErr)
    assert.equal(h.state.mode, expectedMode)
    assert.equal(h.inbounds.length, 0)
    h.verify()
  }

  // Claim 409 does not hold active lock
  const hc = createMock()
  hc.intercept = path => {
    if (path === 'queue/claim') return { status: 409, body: '{}' }
  }
  await hc.start()
  assert.equal(hc.state.status, 'conflict')
  assert.equal(hc.state.active, null)
  assert.equal(hc.inbounds.length, 0)
  hc.verify()
})

test('restart after dispatch_intent loses proof, enters unknown, never replays, and recovers only after check', async () => {
  const h = createMock()
  h.crashAt = 'dispatch_intent'
  void h.start()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.state.active.phase, 'dispatch_intent')

  h.restart()
  await h.start()
  assert.equal(h.state.status, 'unknown')
  assert.equal(h.state.error, 'proof_lost')
  assert.equal(h.inbounds.length, 0)

  const page = JSON.stringify(await h.view())
  assert.ok(page.includes('unknown'))
  assert.ok(page.includes('proof_lost'))

  // Active attempt blocks unlock
  assert.ok((await h.action('recover')).error)

  // Terminal attempt allows unlock and stays paused
  h.attemptState = 'cancelled'
  await h.action('check')
  assert.equal(h.state.active.checked, true)
  await h.action('recover')
  assert.equal(h.state.active, null)
  assert.equal(h.state.mode, 'paused')
  assert.equal(h.state.status, 'paused')
  assert.equal(h.inbounds.length, 0)
  h.verify()
})

test('secret or private path in description and done reply fails closed while relative paths and https pass', async () => {
  const h1 = createMock()
  h1.taskTitle = 'Rotate token=abc123'
  await h1.start()
  assert.equal(h1.state.error, 'unsafe_content')
  assert.equal(h1.inbounds.length, 0)
  h1.verify()

  const unsafeSamples = [
    'Here is ' + sampleToken,
    'Read C:\\Users\\alice\\notes.txt',
    'Check /home/alice/secret',
    '见/home/alice/secret',
    '路径/etc/passwd',
    '报告见/opt/app/config',
    'Open file:///tmp/x',
    'Bidi \u202e text',
    'Alm \u061c text',
    'Lrm \u200e text',
    'Rlm \u200f text',
    'Vtab \u000b text',
    'Del \u007f text',
    'FF \u000c text',
    'Ctrl \u001b text',
  ]
  for (const badDesc of unsafeSamples) {
    const h2 = createMock()
    h2.description = badDesc
    await h2.start()
    assert.equal(h2.state.error, 'unsafe_content', 'expected unsafe_content for desc: ' + JSON.stringify(badDesc))
    assert.equal(h2.inbounds.length, 0)
    h2.verify()
  }

  for (const badReply of unsafeSamples) {
    const hr = createMock()
    await hr.start()
    await hr.reply({ payload: { status: 'done', body: badReply } })
    assert.equal(hr.state.status, 'unknown', 'expected unknown for reply: ' + JSON.stringify(badReply))
    assert.equal(hr.state.error, 'unsafe_content', 'expected unsafe_content for reply: ' + JSON.stringify(badReply))
    assert.ok(!hr.calls.some(c => c.path === 'notes' || c.path.endsWith('/submit')))
    hr.verify()
  }

  const safeText = [
    'Verified server/app.ts, ./server/app.ts, ../shared/util.ts, docs/adding-assets.md',
    '正常中文、比例 3/4、时间 12:30、风险/变更/消费/上线、file: not found',
    'PR: https://example.com/pr/49\t(ok)\r\nDone.',
  ].join('\n')
  const hOk = createMock()
  hOk.description = safeText
  await hOk.start()
  assert.equal(hOk.inbounds.length, 1, 'safe description should dispatch')
  await hOk.reply({ payload: { status: 'done', body: safeText } })
  assert.equal(hOk.state.status, 'in_review', 'safe reply should submit')
  hOk.verify()

  const h3 = createMock()
  h3.taskTitle = 'Inspect C:\\secret\\project\\file.txt'
  await h3.start()
  assert.equal(h3.inbounds.length, 1)
  assert.ok(!h3.inbounds[0].payload.keyTitle.includes('C:\\secret'))
  assert.ok(!h3.inbounds[0].payload.text.includes('C:\\secret'))
  assert.ok(h3.inbounds[0].payload.keyTitle.includes('[redacted]'))
  h3.verify()
})

test('history keeps last 8 redacted entries across restart and filters by taskId', async () => {
  const h = createMock()
  await h.start()
  for (let i = 0; i < 9; i++) {
    assert.ok(h.state.active, 'expected active task before reply #' + i)
    await h.reply({ payload: { status: 'done', body: 'Report #' + i } })
    if (i < 8) {
      h.timers[0].fn()
      for (let t = 0; t < 40 && h.state.active?.phase !== 'tracking'; t++) {
        await new Promise(resolve => setImmediate(resolve))
      }
      assert.equal(h.state.active?.phase, 'tracking', 'expected next task dispatched after reply #' + i)
    }
  }
  assert.equal(h.state.history.length, 8)
  const oldestOp = h.state.history.at(-1).operationId

  h.restart()
  assert.equal((await h.action('history', { taskId: 'abc' })).error, 'invalid_task_id')
  assert.equal((await h.action('history', { taskId: '0' })).error, 'invalid_task_id')
  await h.action('history', { taskId: '999' })
  assert.ok(!JSON.stringify(await h.view()).includes(oldestOp))
  await h.action('history', { taskId: '1' })
  assert.ok(JSON.stringify(await h.view()).includes(oldestOp))
  h.verify()
})

test('pause and stop clear timers and prevent silent drop of active tasks', async () => {
  // Idle pause & resume
  const h1 = createMock({ hasItems: false })
  await h1.start()
  assert.equal(h1.timers.length, 1)
  await h1.action('pause')
  assert.equal(h1.state.mode, 'paused')
  assert.equal(h1.state.status, 'paused')
  assert.equal(h1.timers.length, 0)
  await h1.action('resume')
  assert.equal(h1.state.mode, 'auto')
  assert.equal(h1.state.status, 'idle')
  assert.equal(h1.timers.length, 1)
  await h1.stop()
  assert.equal(h1.timers.length, 0)
  assert.equal(h1.statuses.at(-1).state, 'off')
  h1.verify()

  // Pause while active preserves active task as unknown
  const h2 = createMock()
  await h2.start()
  assert.ok(h2.state.active)
  await h2.action('pause')
  assert.equal(h2.state.status, 'unknown')
  assert.equal(h2.state.error, 'paused')
  assert.ok(h2.state.active)
  assert.equal(h2.timers.length, 0)
  h2.verify()

  // Pause while poll in flight prevents claim
  const h3 = createMock()
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  h3.intercept = async path => {
    if (path.startsWith('queue/available')) {
      entered.resolve()
      await release.promise
    }
  }
  const starting = h3.start()
  await entered.promise
  const pausing = h3.action('pause')
  release.resolve()
  await Promise.all([starting, pausing])
  assert.equal(h3.state.mode, 'paused')
  assert.equal(h3.inbounds.length, 0)
  h3.verify()
})
