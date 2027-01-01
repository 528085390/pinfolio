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
      status: 'doing', blocked: false, assigneeKind: 'agent', title: h.taskTitle, description: h.description || 'Test only' })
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

test('readable unique dispatchTitle respects maxLength, persists before handoff, and distinguishes same-name tasks', async () => {
  const h = mock()
  h.taskTitle = 'Verify billing invoice reconciliation across weekly exports with very long summary text'
  h.tools[1].inputSchema.properties.title.maxLength = 72
  const seen = []
  h.handoff = () => {
    seen.push({ phase: h.state.active.phase, persistedTitle: h.state.active.title, runTitle: h.runs.at(-1).title })
    return { failed: false, data: { requestId: 'request-' + h.runs.length, botSessionId: 'session-' + h.runs.length } }
  }
  await h.enable()
  await h.wake()
  const firstOp = h.state.active.operationId
  assert.match(firstOp, /^kd-1-[0-9a-f]+-[0-9a-f]{13}$/)
  assert.doesNotMatch(firstOp.slice(3), /[sk]/i)
  const firstTitle = h.state.active.title
  assert.equal(seen[0].phase, 'dispatch_intent')
  assert.equal(seen[0].persistedTitle, seen[0].runTitle)
  assert.ok(firstTitle.length <= 72, 'title exceeds maxLength: ' + firstTitle.length)
  assert.ok(firstTitle.startsWith('Pinfolio #1 · '))
  assert.ok(firstTitle.endsWith(' · ' + firstOp))
  assert.ok(firstTitle.includes('…'))

  h.status = 'delivered'
  await h.wake()
  assert.equal(h.state.status, 'in_review')

  // Second task with identical title gets a distinct operationId and title
  await h.wake()
  assert.equal(h.runs.length, 2)
  assert.notEqual(h.state.active.operationId, firstOp)
  assert.notEqual(h.state.active.title, firstTitle)
  assert.ok(h.state.active.title.endsWith(' · ' + h.state.active.operationId))
  h.verify()
})

test('title maxLength too short refuses before claim', async () => {
  const h = mock()
  h.tools[1].inputSchema.properties.title.maxLength = 30
  await h.enable()
  await h.wake()
  assert.equal(h.state.error, 'title_too_short')
  assert.equal(h.calls.filter(c => c.path === 'queue/claim').length, 0)
  assert.equal(h.runs.length, 0)
  h.verify()
})

test('legacy Pinfolio <operationId> title reconciles cleanly without replay', async () => {
  const h = mock()
  await h.enable()
  h.handoff = () => {
    const op = h.state.active.operationId
    // Simulate an older dispatcher record with legacy title format
    h.runs.at(-1).title = 'Pinfolio ' + op
    delete h.state.active.title
    throw new Error('lost')
  }
  await h.wake()
  assert.equal(h.state.status, 'unknown')
  assert.equal(h.state.active.phase, 'dispatch_intent')
  h.restart()
  await h.action('check')
  assert.equal(h.state.active.externalRunId, 'request-1')
  assert.equal(h.runs.length, 1)
  h.verify()
})

test('null sessionId shows unavailable notice and omits kettu://session link in page, note and submit', async () => {
  let noteContent = ''
  let submitSummary = ''
  const h = mock()
  h.botSessionId = null
  h.readSessionId = null
  h.intercept = (path, init) => {
    if (path === 'notes') noteContent = JSON.parse(init.body).content
    if (path.endsWith('/submit')) submitSummary = JSON.parse(init.body).summary
  }
  await h.enable()
  await h.wake()
  const ref = 'Task: 1 · Attempt: 3 · ' + h.state.active.operationId
  const activePage = JSON.stringify(await h.view())
  assert.ok(activePage.includes('kettu://request/request-1'))
  assert.ok(!activePage.includes('kettu://session/'))
  assert.ok(activePage.includes('未建立或 Kettu 未返回可验证的工作会话 ID'))
  assert.ok(activePage.includes('如何找到工作会话'))
  h.status = 'delivered'
  await h.wake()
  assert.equal(h.state.status, 'in_review')
  assert.ok(noteContent.includes(ref))
  assert.ok(submitSummary.includes(ref))
  assert.ok(noteContent.includes('kettu://request/request-1'))
  assert.ok(!noteContent.includes('kettu://session/'))
  assert.ok(noteContent.includes('Session unavailable'))
  assert.ok(submitSummary.includes('kettu://request/request-1'))
  assert.ok(!submitSummary.includes('kettu://session/'))
  h.verify()
})

test('history keeps last 8 records across restart, filters by taskId, rejects invalid filter, and clears on bot switch', async () => {
  const h = mock()
  await h.enable()
  for (let i = 0; i < 9; i++) {
    h.status = 'running'
    await h.wake()
    h.status = 'delivered'
    await h.wake()
  }
  assert.equal(h.state.history.length, 8)
  const oldest = h.state.history.at(-1).operationId
  assert.ok(h.state.history.every(r => r.operationId !== 'kd-1-missing'))
  h.restart()
  const allView = JSON.stringify(await h.view())
  assert.ok(allView.includes(oldest))
  assert.ok(allView.includes('Task / Attempt / Operation'))

  assert.equal((await h.action('history', { taskId: 'abc' })).error, 'invalid_task_id')
  assert.equal((await h.action('history', { taskId: '0' })).error, 'invalid_task_id')
  await h.action('history', { taskId: '999' })
  assert.ok(JSON.stringify(await h.view()).includes('本机近期记录未命中'))
  await h.action('history', { taskId: '1' })
  assert.ok(JSON.stringify(await h.view()).includes(oldest))
  await h.action('history', { taskId: '' })

  // Switching to a different Bot clears previous Bot history
  h.botMeta = { id: 'bot-other', name: 'Other' }
  h.local = [{ id: 'bot-other', agentId: 'trial' }]
  await h.action('bind', { bot: 'bot-other', project: 'scope' })
  assert.equal(h.state.history, undefined)
  assert.equal(h.state.last, undefined)
  h.verify()
})

test('secret title fails closed, path title redacts, slash projectName stays safe, https evidence passes, path evidence fails', async () => {
  // 1) Secret in task title must be refused before handoff
  const h1 = mock()
  h1.taskTitle = 'Rotate token=topsecret-123'
  await h1.enable()
  await h1.wake()
  assert.equal(h1.state.error, 'unsafe_content')
  assert.equal(h1.runs.length, 0)
  h1.verify()

  // 2) Absolute path in task title/projectName is redacted; project key absolute path is hashed; slash in projectName does not break heartbeat; hostLabel dedup is case-insensitive
  const h2 = mock()
  h2.taskTitle = 'Check C:\\private\\folder'
  h2.projectMeta = { projectKey: 'C:\\secret\\workspace', projectName: 'org/repo' }
  h2.local = [{ id: 'bot-test', agentId: 'trial', hostName: 'LOCAL' }]
  h2.reply = JSON.stringify({ report: 'Verified cleanly', evidence: 'See https://example.com/pr/49 and server/app.ts' })
  const form = (await h2.view()).blocks.find(b => b.type === 'form' && b.id === 'binding')
  const hashedProject = form.fields.find(f => f.key === 'project').options[0].value
  assert.ok(hashedProject.startsWith('ref-'))
  assert.ok(!hashedProject.includes('secret'))
  await h2.enable({ bot: 'bot-test', project: hashedProject })
  assert.equal(h2.state.binding.projectName, hashedProject)
  await h2.wake()
  assert.equal(h2.state.status, 'accepted', h2.state.error)
  assert.ok(!JSON.stringify(h2.state).includes('C:\\secret\\workspace'))
  assert.ok(!JSON.stringify(h2.state).includes('C:\\private\\folder'))
  assert.ok(h2.state.active.project.startsWith('ref-'))
  assert.equal(h2.state.active.hostLabel, '')
  assert.ok(!JSON.stringify(await h2.view()).includes('local · LOCAL'))
  h2.status = 'delivered'
  await h2.wake()
  assert.equal(h2.state.status, 'in_review', h2.state.error)
  h2.verify()

  // 2b) projectName as absolute path never enters plugin storage during bind or wake
  const hPathName = mock()
  hPathName.projectMeta = { projectKey: 'scope', projectName: 'C:\\secret\\project-dir' }
  hPathName.local = [{ id: 'bot-test', agentId: 'trial', hostName: 'Local' }]
  await hPathName.enable({ bot: 'bot-test', project: 'scope' })
  assert.equal(hPathName.state.binding.projectName, 'scope')
  assert.ok(!JSON.stringify(hPathName.state).includes('C:\\secret\\project-dir'))
  await hPathName.wake()
  assert.equal(hPathName.state.active.hostLabel, '')
  assert.ok(!JSON.stringify(hPathName.state).includes('C:\\secret\\project-dir'))
  hPathName.verify()

  // 3) Evidence containing local path or URL with credentials is refused
  for (const badEvidence of ['See C:\\Users\\alice\\file.txt', 'Check /etc/passwd', 'Open file:///tmp/x', 'https://user:pass@example.com/a']) {
    const h3 = mock()
    h3.reply = JSON.stringify({ report: 'Verified cleanly', evidence: badEvidence })
    await h3.enable()
    await h3.wake()
    h3.status = 'delivered'
    await h3.wake()
    assert.equal(h3.state.status, 'unknown', 'should reject evidence: ' + badEvidence)
    assert.equal(h3.state.error, 'unsafe_content')
    h3.verify()
  }
})

test('waiting_user notice is displayed and secret path in task.title never enters handoff title', async () => {
  const h = mock()
  h.taskTitle = 'Fix /Users/private/repo issue'
  await h.enable()
  await h.wake()
  assert.ok(!h.runs[0].title.includes('/Users/private/repo'))
  h.status = 'waiting_user'
  await h.wake()
  const page = JSON.stringify(await h.view())
  assert.ok(page.includes('需人工核对'))
  assert.ok(page.includes('waiting_user'))
  h.verify()
})

test('issue #52: reply validation codes, code fence stripping, bidi/path/length rejection, and blocked heartbeat', async () => {
  // Valid single outer code fence succeeds without blocking
  const hFenceOk = mock()
  hFenceOk.reply = '```json\n' + JSON.stringify({ report: 'Fenced report ok', evidence: 'unit-test-pass' }) + '\n```'
  await hFenceOk.enable()
  await hFenceOk.wake()
  hFenceOk.status = 'delivered'
  await hFenceOk.wake()
  assert.equal(hFenceOk.state.status, 'in_review', hFenceOk.state.error)
  assert.equal(hFenceOk.runs.length, 1)
  hFenceOk.verify()

  const cases = [
    ['bad json', 'not-json-at-all', 'reply_invalid_json'],
    ['array json', '["a","b"]', 'reply_invalid_json'],
    ['fenced bad json', '```json\n{bad json\n```', 'reply_fence_invalid_json'],
    ['prose around json', 'Done! ' + reply, 'reply_invalid_json'],
    ['missing report', JSON.stringify({ evidence: 'ok' }), 'missing_evidence'],
    ['missing evidence', JSON.stringify({ report: 'ok' }), 'missing_evidence'],
    ['placeholder evidence', JSON.stringify({ report: 'ok', evidence: 'done' }), 'missing_evidence'],
    ['too long', JSON.stringify({ report: 'x'.repeat(16050), evidence: 'ok' }), 'reply_too_long'],
    ['windows path', JSON.stringify({ report: 'ok', evidence: 'C:\\private\\file.txt' }), 'unsafe_content'],
    ['unix path', JSON.stringify({ report: 'ok', evidence: '/etc/shadow' }), 'unsafe_content'],
    ['bidi RLO', JSON.stringify({ report: 'ok \u202eabc', evidence: 'test-1' }), 'unsafe_content'],
    ['bidi RLM', JSON.stringify({ report: 'ok \u200fabc', evidence: 'test-1' }), 'unsafe_content'],
    ['arabic letter mark', JSON.stringify({ report: 'ok \u061cabc', evidence: 'test-1' }), 'unsafe_content'],
    ['control esc', JSON.stringify({ report: 'ok \u001b[31m', evidence: 'test-1' }), 'unsafe_content'],
    ['credential', JSON.stringify({ report: 'token=supersecret123', evidence: 'test-1' }), 'unsafe_content'],
  ]

  for (const [name, badReply, expectedCode] of cases) {
    const sentHeartbeats = []
    const h = mock()
    h.intercept = (path, init) => {
      if (path.endsWith('/heartbeat') && init.body) sentHeartbeats.push(JSON.parse(init.body))
    }
    await h.enable()
    await h.wake()
    h.status = 'delivered'
    h.reply = badReply
    await h.wake()
    assert.equal(h.state.status, 'unknown', name)
    assert.equal(h.state.mode, 'paused', name)
    assert.equal(h.state.error, expectedCode, name)
    assert.equal(h.state.active.phase, 'delivery_blocked', name)
    assert.equal(h.state.active.deliveryStage, 'validating', name)
    assert.equal(h.state.active.deliveryError, expectedCode, name)
    assert.equal(h.state.active.deliveryReportStatus, 'reported', name)
    assert.equal(h.state.active.externalRunId, 'request-1', name)
    assert.equal(h.runs.length, 1, name)
    assert.ok(!h.calls.some(c => c.path === 'notes' || c.path.endsWith('/submit')), name)
    const lastHb = sentHeartbeats.at(-1)
    assert.equal(lastHb.kettu.status, 'delivered', name)
    assert.equal(lastHb.kettu.deliveryStage, 'validating', name)
    assert.equal(lastHb.kettu.deliveryError, expectedCode, name)
    // Raw reply must never appear in persisted state or status view
    const stateText = JSON.stringify(h.state)
    const viewText = JSON.stringify(await h.view())
    assert.ok(viewText.includes('交付阻塞') && viewText.includes(expectedCode), name)
    assert.ok(viewText.includes('deliver_retry'), name)
    assert.ok(!stateText.includes('supersecret123') && !viewText.includes('supersecret123'), name)
    assert.ok(!stateText.includes('not-json-at-all') && !viewText.includes('not-json-at-all'), name)
    h.verify()
  }

  // Safe recovery: deliver_retry re-validates updated reply and submits ONCE without re-dispatching
  const hr = mock()
  await hr.enable()
  await hr.wake()
  hr.status = 'delivered'
  hr.reply = 'invalid raw reply'
  await hr.wake()
  assert.equal(hr.state.active.phase, 'delivery_blocked')
  assert.equal(hr.runs.length, 1)
  hr.reply = reply
  await hr.action('deliver_retry')
  assert.equal(hr.state.status, 'in_review', hr.state.error)
  assert.equal(hr.state.mode, 'paused')
  assert.equal(hr.runs.length, 1)
  assert.equal(hr.calls.filter(c => c.path === 'notes').length, 1)
  assert.equal(hr.calls.filter(c => c.path.endsWith('/submit')).length, 1)
  hr.verify()

  // Restart loses in-memory deliveryProof -> deliver_retry must refuse cleanly
  const hRestart = mock()
  await hRestart.enable()
  await hRestart.wake()
  hRestart.status = 'delivered'
  hRestart.reply = 'bad'
  await hRestart.wake()
  hRestart.restart()
  assert.equal((await hRestart.action('deliver_retry')).error, 'proof_lost')
  const restartView = JSON.stringify(await hRestart.view())
  assert.ok(!restartView.includes('"id":"deliver_retry"'))
  hRestart.verify()

  // Pause clears deliveryProof -> deliver_retry refuses
  const hPause = mock()
  await hPause.enable()
  await hPause.wake()
  hPause.status = 'delivered'
  hPause.reply = 'bad'
  await hPause.wake()
  await hPause.action('pause')
  assert.equal((await hPause.action('deliver_retry')).error, 'proof_lost')
  hPause.verify()

  // Reconcile (check) during active delivery_blocked lease preserves deliveryProof so deliver_retry still works once
  const hCheckKeep = mock()
  await hCheckKeep.enable()
  await hCheckKeep.wake()
  hCheckKeep.status = 'delivered'
  hCheckKeep.reply = 'bad'
  await hCheckKeep.wake()
  assert.equal(hCheckKeep.state.active.phase, 'delivery_blocked')
  await hCheckKeep.action('check')
  assert.equal(hCheckKeep.state.active.attemptState, 'running')
  assert.ok(JSON.stringify(await hCheckKeep.view()).includes('"id":"deliver_retry"'))
  hCheckKeep.reply = reply
  await hCheckKeep.action('deliver_retry')
  assert.equal(hCheckKeep.state.status, 'in_review', hCheckKeep.state.error)
  assert.equal(hCheckKeep.runs.length, 1)
  assert.equal(hCheckKeep.calls.filter(c => c.path === 'notes').length, 1)
  assert.equal(hCheckKeep.calls.filter(c => c.path.endsWith('/submit')).length, 1)
  hCheckKeep.verify()

  // Reconcile (check) finding terminal attemptState clears deliveryProof
  const hCheckTerm = mock()
  await hCheckTerm.enable()
  await hCheckTerm.wake()
  hCheckTerm.status = 'delivered'
  hCheckTerm.reply = 'bad'
  await hCheckTerm.wake()
  hCheckTerm.attempt = 'cancelled'
  await hCheckTerm.action('check')
  assert.equal(hCheckTerm.state.active.attemptState, 'cancelled')
  assert.equal((await hCheckTerm.action('deliver_retry')).error, 'proof_lost')
  assert.ok(!JSON.stringify(await hCheckTerm.view()).includes('"id":"deliver_retry"'))
  hCheckTerm.verify()

  // http_401 on note immediately clears deliveryProof (cannot deliver_retry)
  const h401 = mock()
  h401.intercept = path => {
    if (path === 'notes') return { status: 401, body: '{}' }
  }
  await h401.enable()
  await h401.wake()
  h401.status = 'delivered'
  await h401.wake()
  assert.equal(h401.state.active.deliveryError, 'http_401')
  assert.equal((await h401.action('deliver_retry')).error, 'proof_lost')
  assert.ok(!JSON.stringify(await h401.view()).includes('"id":"deliver_retry"'))
  h401.verify()
})

test('issue #52: note 403/5xx, submit 403/409/5xx/408, offline, and idempotent retry recovery', async () => {
  // note 403 -> reports note_create/http_403; after fix, deliver_retry uses new key and submits ONCE
  {
    const h = mock()
    let denyNote = true
    const heartbeats = []
    h.intercept = (path, init) => {
      if (path.endsWith('/heartbeat') && init.body) heartbeats.push(JSON.parse(init.body))
      if (path === 'notes' && denyNote) return { status: 403, body: JSON.stringify({ message: 'forbidden' }) }
    }
    await h.enable()
    await h.wake()
    h.status = 'delivered'
    await h.wake()
    assert.equal(h.state.active.deliveryStage, 'note_create')
    assert.equal(h.state.active.deliveryError, 'http_403')
    assert.equal(h.state.active.deliveryReportStatus, 'reported')
    assert.equal(heartbeats.at(-1).kettu.deliveryError, 'http_403')
    const firstNoteKey = h.calls.filter(c => c.path === 'notes')[0].key
    denyNote = false
    await h.action('deliver_retry')
    assert.equal(h.state.status, 'in_review', h.state.error)
    assert.equal(h.runs.length, 1)
    const noteKeys = h.calls.filter(c => c.path === 'notes').map(c => c.key)
    assert.equal(noteKeys.length, 2)
    assert.notEqual(noteKeys[0], noteKeys[1])
    assert.ok(noteKeys[1].endsWith(':note-r1'), firstNoteKey + ' vs ' + noteKeys[1])
    assert.equal(h.calls.filter(c => c.path.endsWith('/submit')).length, 1)
    h.verify()
  }

  // note 500 without committed receipt -> unconfirmed, retry refuses to duplicate note
  {
    const h = mock()
    h.intercept = path => {
      if (path === 'notes') return { status: 500, body: '{}' }
    }
    await h.enable()
    await h.wake()
    h.status = 'delivered'
    await h.wake()
    assert.equal(h.state.active.deliveryStage, 'note_create')
    assert.equal(h.state.active.deliveryError, 'unconfirmed')
    assert.equal((await h.action('deliver_retry')).error, 'unconfirmed')
    assert.equal(h.calls.filter(c => c.path === 'notes').length, 1)
    assert.equal(h.runs.length, 1)
    h.verify()
  }

  // submit 403 / 409 -> keeps noteId, skips creating second note on deliver_retry
  for (const status of [403, 409]) {
    const h = mock()
    let failSubmit = true
    h.intercept = path => {
      if (path.endsWith('/submit') && failSubmit) return { status, body: '{}' }
    }
    await h.enable()
    await h.wake()
    h.status = 'delivered'
    await h.wake()
    assert.equal(h.state.active.deliveryStage, 'submit')
    assert.equal(h.state.active.deliveryError, 'http_' + status)
    assert.equal(h.state.active.noteId, 5)
    failSubmit = false
    await h.action('deliver_retry')
    assert.equal(h.state.status, 'in_review', h.state.error)
    assert.equal(h.calls.filter(c => c.path === 'notes').length, 1)
    assert.equal(h.calls.filter(c => c.path.endsWith('/submit')).length, 2)
    assert.equal(h.runs.length, 1)
    h.verify()
  }

  // submit 500 and timeout (408) -> unconfirmed, never blind double-submit
  for (const status of [500, 408]) {
    const h = mock()
    h.intercept = path => {
      if (path.endsWith('/submit')) return { status, body: '{}' }
    }
    await h.enable()
    await h.wake()
    h.status = 'delivered'
    await h.wake()
    assert.equal(h.state.active.deliveryStage, 'submit')
    assert.equal(h.state.active.deliveryError, 'unconfirmed')
    assert.equal(h.state.active.noteId, 5)
    assert.equal((await h.action('deliver_retry')).error, 'unconfirmed')
    assert.equal(h.calls.filter(c => c.path.endsWith('/submit')).length, 1)
    h.verify()
  }

  // network unreachable during note create -> offline report status, does not fabricate success/failure
  {
    const h = mock()
    h.intercept = path => {
      if (path === 'notes') throw new Error('network down')
    }
    await h.enable()
    await h.wake()
    h.status = 'delivered'
    await h.wake()
    assert.equal(h.state.status, 'unknown')
    assert.equal(h.state.active.deliveryStage, 'note_create')
    assert.equal(h.state.active.deliveryError, 'unconfirmed')
    assert.equal(h.state.active.deliveryReportStatus, 'reported')
    h.verify()
  }
  {
    const h = mock()
    h.intercept = path => {
      if (path === 'notes' || path === 'operation') throw new Error('network down')
    }
    await h.enable()
    await h.wake()
    h.status = 'delivered'
    await h.wake()
    assert.equal(h.state.status, 'unknown')
    assert.equal(h.state.active.deliveryStage, 'note_create')
    assert.equal(h.state.active.deliveryError, 'offline')
    assert.equal(h.state.active.deliveryReportStatus, 'offline')
    assert.equal(h.runs.length, 1)
    h.verify()
  }
})
