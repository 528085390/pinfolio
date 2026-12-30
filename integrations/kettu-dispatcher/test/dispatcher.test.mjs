import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { harness, sample, scopes, reply } from '../checks/fake.mjs'

const ok = data => ({ status: 200, body: JSON.stringify(data) })
const mock = () => {
  let lease
  const receipts = new Map()
  const h = harness(async (path, init) => {
    if (h.intercept) {
      const response = await h.intercept(path, init)
      if (response) return response
    }
    if (path === 'capabilities') return ok({ scopes })
    if (path === 'queue/available?limit=1') return ok({ items: [{ id: 1, version: 1, queueState: 'queued' }], nextCursor: 'cursor' })
    const key = init.headers['Idempotency-Key']
    const payload = init.body && JSON.parse(init.body)
    const until = () => new Date(Date.now() + 30000).toISOString()
    if (path === 'operation') return ok(receipts.get(key) ?? { state: 'unconfirmed' })
    if (path === 'queue/claim') {
      lease = { taskId: 1, attemptId: 3, fencingEpoch: 4, taskVersion: 2,
        version: 1, leaseUntil: until(), operationId: payload.operationId }
      return ok({ ...lease, leaseProof: 'pfl_' + 'x'.repeat(43) })
    }
    if (path === 'tasks/1') return ok({ id: 1, version: 2, queueEnabled: true, queueFencingEpoch: 4,
      status: 'doing', blocked: false, assigneeKind: 'agent', title: 'Fixture', description: h.description || 'Test only' })
    if (path === 'queue/attempts/3') return ok({ ...lease, id: 3, state: h.attempt ?? 'running' })
    if (path.endsWith('/heartbeat')) {
      if (payload.version !== lease.version || payload.taskVersion !== 2 || payload.fencingEpoch !== 4 ||
          payload.leaseProof !== 'pfl_' + 'x'.repeat(43)) return { status: 409 }
      lease.version++
      lease.leaseUntil = until()
      return ok({ ...lease, state: 'running' })
    }
    if (path === 'notes') {
      receipts.set(key, { state: 'committed', action: 'note_create', id: 5 })
      if (h.dropNote) throw new Error('lost')
      return ok({ id: 5 })
    }
    if (path.endsWith('/submit')) return ok({ ...lease, status: 'in_review', state: 'submitted', resultNoteId: payload.resultNoteId })
    return { status: 404 }
  })
  return h
}

test('least privilege, empty origin, paused, dry run and unsupported session/schema', async () => {
  const manifest = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url)))
  const entry = manifest.extensions['sh.kettu']
  assert.deepEqual(entry.permissions, ['background', 'network:pinfolio.invalid', 'workspace.read', 'bots.manage'])
  assert.equal(entry.settings.find(x => x.key === 'token').type, 'secret')
  assert.equal(entry.settings.find(x => x.key === 'origin').default, undefined)
  const h = mock()
  await h.wake()
  assert.equal(h.calls.length, 0)
  await h.action('bind')
  await h.wake()
  assert.equal(h.state.candidates, '1+')
  assert.equal(h.state.status, 'dry_run')
  h.tools[1].needsSession = true
  await h.action('enable')
  assert.equal(h.state.mode, 'paused')
  assert.equal(h.state.error, 'unsupported')
  h.tools[1].needsSession = false
  delete h.tools[2].inputSchema.properties.requestId
  await h.action('enable')
  assert.equal(h.state.error, 'unsupported')
  assert.ok(!h.calls.some(c => c.path === 'queue/claim'))
  await h.view()
  h.verify()
})

test('probe needs no token, local external accounts and ambiguous handles cannot receive work', async () => {
  const h = mock()
  await h.action('probe')
  assert.equal(h.calls.length, 0)
  assert.equal(h.state.support, 'schema_ok')
  for (const local of [[{ id: 'bot-test', service: 'other' }],
    [{ id: 'bot-test', agentId: 'trial' }, { id: 'other', handle: 'Bot-Test' }]]) {
    h.local = local
    await h.action('bind')
    assert.equal(h.state.error, 'check_local_bot')
    assert.equal(h.state.mode, 'paused')
  }
  assert.equal(h.runs.length, 0)
})

test('only exact HTTPS origin, no credentials, paths, alternate ports or redirects', async () => {
  for (const origin of ['', 'http://pinfolio.invalid', 'https://pinfolio.invalid/', 'https://pinfolio.invalid:444',
    'https://pinfolio.invalid@untrusted.test', 'https://pinfolio.invalid.evil.test']) {
    const h = mock()
    h.settings.origin = origin
    await h.action('bind')
    assert.equal(h.calls.length, 0)
    assert.equal(h.state.error, 'check_settings')
  }
  const h = mock()
  h.intercept = () => ({ status: 307 })
  await h.action('bind')
  assert.equal(h.state.error, 'redirect')
  assert.equal(h.calls.length, 1)
  h.verify()
})

for (const failure of [401, 403, 'offline', 'missing_scopes', 'bot_busy']) {
  test('no claim on ' + failure, async () => {
    const h = mock()
    await h.enable()
    if (failure === 'bot_busy') h.botState = 'paused'
    else h.intercept = () => {
      if (failure === 'offline') throw new Error(sample)
      if (failure === 'missing_scopes') return ok({ scopes: scopes.slice(0, 4) })
      return { status: failure, body: sample }
    }
    await h.wake()
    assert.equal(h.state.error, typeof failure === 'number' ? 'http_' + failure : failure)
    assert.equal(h.timers.length, 0)
    assert.ok(!h.calls.some(c => c.path === 'queue/claim'))
    await h.view()
    h.verify()
  })
}

test('pause while polling invalidates in-flight work, overlapping wakes coalesce', async () => {
  const h = mock()
  await h.enable()
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  h.intercept = async path => {
    if (path.startsWith('queue/available')) { entered.resolve(); await resume.promise }
  }
  const poll = h.wake()
  await entered.promise
  const stop = h.action('pause')
  await h.wake()
  resume.resolve()
  await Promise.all([poll, stop])
  await h.wake()
  assert.equal(h.state.mode, 'paused')
  assert.ok(!h.calls.some(c => c.path === 'queue/claim'))
  h.verify()
})

test('unconfirmed claim stops even when another task is available', async () => {
  const h = mock()
  await h.enable()
  h.intercept = path => { if (path === 'queue/claim') throw new Error('lost') }
  await h.wake()
  await h.wake()
  assert.equal(h.state.error, 'unconfirmed')
  assert.equal(h.state.status, 'unknown')
  assert.equal(h.calls.filter(c => c.path === 'queue/claim').length, 1)
  assert.equal(h.runs.length, 0)
  h.verify()
})

test('receipt lookup conflict after a lost claim cannot release the local hold', async () => {
  const h = mock()
  await h.enable()
  h.intercept = path => {
    if (path === 'queue/claim') throw new Error('lost')
    if (path === 'operation') return { status: 409 }
  }
  await h.wake()
  await h.wake()
  assert.equal(h.state.status, 'unknown')
  assert.equal(h.state.active.phase, 'claim')
  assert.equal(h.calls.filter(c => c.path === 'queue/claim').length, 1)
  h.verify()
})

for (const loss of ['timeout', 'lost', 'missing_id']) {
  test('handoff ' + loss + ' persists intent and reconciles without replay', async () => {
    const h = mock()
    await h.enable()
    h.handoff = () => {
      if (loss === 'missing_id') return { failed: false, data: { botSessionId: 's-1' } }
      if (loss === 'timeout') {
        h.timers[0].fn()
        return new Promise(() => {})
      }
      throw new Error(sample)
    }
    await h.wake()
    assert.equal(h.state.status, 'unknown')
    assert.equal(h.state.active.phase, 'dispatch_intent')
    h.restart()
    await h.wake()
    await h.action('check')
    assert.equal(h.state.active.externalRunId, 'request-1')
    assert.ok((await h.action('recover')).error)
    h.attempt = 'cancelled'
    assert.ok((await h.action('recover')).error)
    h.status = 'cancelled'
    await h.action('recover')
    assert.equal(h.state.mode, 'paused')
    assert.ok(!h.state.active)
    await h.wake()
    assert.equal(h.runs.length, 1)
    await h.view()
    h.verify()
  })
}

test('process crash after durable intent never starts a second dispatch', async () => {
  for (const phase of ['dispatch_intent', 'tracking']) {
    const h = mock()
    await h.enable()
    h.crashAt = phase
    void h.wake()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(h.state.active.phase, phase)
    h.restart()
    const page = await h.view()
    assert.ok(JSON.stringify(page).includes('unknown'))
    await h.action('check')
    await h.wake()
    assert.equal(h.state.status, 'unknown')
    assert.equal(h.runs.length, phase === 'tracking' ? 1 : 0)
    assert.ok(!h.calls.some(c => c.path.endsWith('/submit')))
    h.verify()
  }
})

test('expired lease and changed settings both stop work', async () => {
  for (const expire of [true, false]) {
    const h = mock()
    await h.enable()
    await h.wake()
    assert.ok(h.timers[0].delay <= 10000)
    if (expire) h.state.active.leaseUntil = new Date(0).toISOString()
    else await h.change()
    await h.wake()
    assert.equal(h.state.status, 'unknown')
    assert.equal(h.timers.length, 0)
    assert.equal(h.runs.length, 1)
    h.verify()
  }
})

test('completion without evidence, unsafe data, partial replies and unknown states never submit', async () => {
  for (const [status, text, cut] of [['completed', 'done'], ['completed', '{}'], ['delivered', reply, true],
    ['delivered', JSON.stringify({ report: sample, evidence: 'file' })], ['surprise', reply], ['expired', reply]]) {
    const h = mock()
    await h.enable()
    await h.wake()
    h.status = status
    h.reply = text
    h.cut = cut
    await h.wake()
    assert.equal(h.state.status, 'unknown')
    assert.ok(!h.calls.some(c => c.path === 'notes' || c.path.endsWith('/submit')))
    await h.view()
    h.verify()
  }
})

test('redacts by refusing task text containing credentials before handoff', async () => {
  const h = mock()
  h.description = 'pfl_' + 'a'.repeat(43)
  await h.enable()
  await h.wake()
  assert.equal(h.state.error, 'unsafe_content')
  assert.equal(h.runs.length, 0)
  await h.view()
  h.verify()
})

test('timer renews, waiting_user stays live, lost note response recovered by original key', async () => {
  const h = mock()
  await h.enable()
  await Promise.all([h.wake(), h.wake()])
  h.status = 'waiting_user'
  await h.timers[0].fn()
  assert.equal(h.state.status, 'waiting_user')
  assert.equal(h.state.active.version, 4)
  h.status = 'completed'
  h.dropNote = true
  await h.timers[0].fn()
  assert.equal(h.state.status, 'in_review')
  assert.equal(h.runs.length, 1)
  const notes = h.calls.filter(c => c.path === 'notes')
  assert.equal(notes.length, 1)
  assert.equal(h.calls.find(c => c.path === 'operation').key, notes[0].key)
  assert.equal(h.timers.length, 0)
  await h.view()
  h.verify()
})

test('network requests use a 20s timeout for slow proxy handshakes', async () => {
  const timeouts = []
  const h = mock()
  h.intercept = (path, init) => {
    timeouts.push([path, init.method, init.timeoutMs])
  }
  await h.enable()
  await h.wake()
  assert.ok(timeouts.some(([, method]) => method === 'GET'))
  assert.ok(timeouts.some(([, method]) => method === 'POST'))
  assert.deepEqual(timeouts.filter(([, , ms]) => ms !== 20000), [])
  h.verify()
})
