// 从仓库根执行 node --import tsx --test integrations/kettu-dispatcher/checks/dual.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { harness, scopes } from './fake.mjs'

async function contract(app, sql, expire) {
  let cookie
  async function owner(path, body, method = body ? 'POST' : 'GET') {
    const response = await app.request('/api/' + path, {
      method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify(body),
    })
    assert.ok(response.ok, method + ' ' + path + ' ' + response.status)
    cookie ??= response.headers.get('set-cookie').split(';')[0]
    return response.json()
  }
  await owner('auth/setup', { password: 'isolated-queue-48' })
  const issue = name => owner('auth/agents', { name, scopes, expiresAt: new Date(Date.now() + 3600000).toISOString() })
  const agent = await issue('trial')
  const other = await issue('other')
  const task = (title, extra) => owner('tasks', { title, description: 'Return the test marker',
    assigneeKind: 'agent', assigneeId: agent.id, queueEnabled: true, queueLeaseTtlS: 30, ...extra })
  const dependency = await owner('tasks', { title: 'Owner only' })
  await task('Manual', { queueEnabled: false })
  await task('Blocked', { dependsOnTaskId: dependency.id })
  await task('Other', { assigneeId: other.id })

  const responses = []
  const claimProofs = new Map()
  let drop, barrier
  const network = async (path, init) => {
    if (path === 'queue/claim' && barrier) await barrier()
    const res = await app.request('/api/agent/' + path, init)
    responses.push([path, res.status])
    const body = await res.text()
    if (path === 'queue/claim' && res.status === 200) {
      const parsed = JSON.parse(body)
      if (parsed.attemptId && parsed.leaseProof) claimProofs.set(parsed.attemptId, parsed.leaseProof)
    }
    if (drop?.test(path) && res.ok) {
      drop = null
      throw new Error('response lost')
    }
    return { status: res.status, body }
  }
  const worker = name => harness(network, agent.token, name)
  const a = worker('A')
  const b = worker('B')
  await a.enable()
  await b.enable()
  for (let i = 0; i < 10; i++) await a.wake()
  assert.equal(a.state.status, 'idle')
  assert.equal(a.state.candidates, '0')
  assert.equal(a.runs.length, 0)
  assert.equal(a.calls.filter(r => r.path === 'queue/claim').length, 0)

  const first = await task('Race')
  const latch = Promise.withResolvers()
  let waiting = 0
  barrier = () => {
    if (++waiting === 2) latch.resolve()
    return latch.promise
  }
  await Promise.all([a.wake(), b.wake()])
  barrier = null
  assert.deepEqual(responses.filter(([p]) => p === 'queue/claim').map(([, s]) => s).sort(), [200, 409])
  const [win, lose] = a.state.active ? [a, b] : [b, a]
  assert.equal(lose.state.status, 'conflict')
  assert.equal(lose.runs.length, 0)
  assert.equal(win.state.status, 'accepted', win.state.error)
  assert.equal(win.runs.length, 1)
  assert.equal((await owner('tasks/' + first.id)).status, 'doing')
  const job = win.state.active
  const attempts = await owner('tasks/' + first.id + '/attempts')
  assert.equal(attempts.attempts[0].externalRunId, job.externalRunId)
  assert.equal(attempts.attempts[0].checkpointRef, job.operationId)
  assert.equal(attempts.attempts[0].progressSummary, 'Kettu accepted')
  assert.equal(attempts.attempts[0].kettu.status, 'accepted')
  assert.equal(attempts.attempts[0].kettu.sessionId, 'session-1')
  assert.equal(attempts.attempts[0].kettu.botId, 'bot-test')
  assert.equal(attempts.attempts[0].kettu.host, 'local')
  assert.equal(attempts.attempts[0].kettu.project, 'Trial')
  assert.ok(attempts.attempts[0].kettu.firstSeen.accepted)
  const acceptedAt = attempts.attempts[0].kettu.firstSeen.accepted
  win.status = 'waiting_user'
  await win.wake()
  assert.equal(win.state.status, 'waiting_user')
  assert.ok(win.state.active.version > job.version)
  assert.equal(win.calls.filter(r => r.path === 'notes').length, 0)
  const waitingAttempts = await owner('tasks/' + first.id + '/attempts')
  assert.equal(waitingAttempts.attempts[0].progressSummary, 'Kettu waiting_user')
  assert.equal(waitingAttempts.attempts[0].kettu.status, 'waiting_user')
  assert.equal(waitingAttempts.attempts[0].kettu.firstSeen.accepted, acceptedAt)
  assert.ok(waitingAttempts.attempts[0].kettu.firstSeen.waiting_user)
  // 伪造 @kettu/1 前缀、缺少 externalRunId、progress 与 status 不一致或篡改 botId/project/sessionId 都应被服务端拒绝。
  const rawHb = (body, key) => app.request('/api/agent/queue/attempts/' + job.attemptId + '/heartbeat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + agent.token, 'Idempotency-Key': key },
    body: JSON.stringify(body),
  })
  const realProof = claimProofs.get(job.attemptId)
  assert.ok(realProof)
  const baseKettu = {
    status: 'running', sessionId: 'session-1', botId: 'bot-test', botName: 'Trial', handle: '',
    host: 'local', hostLabel: '', project: 'Trial',
  }
  assert.equal((await rawHb({ fencingEpoch: job.fencingEpoch, leaseProof: 'pfl_' + '0'.repeat(43),
    version: win.state.active.version, progress: '@kettu/1 {}' }, 'forged-prefix')).status, 400)
  assert.equal((await rawHb({ fencingEpoch: job.fencingEpoch, leaseProof: 'pfl_' + '0'.repeat(43),
    version: win.state.active.version, progress: 'Kettu running', kettu: baseKettu }, 'missing-run-id')).status, 400)
  assert.equal((await rawHb({ fencingEpoch: job.fencingEpoch, leaseProof: realProof,
    version: win.state.active.version, progress: 'Kettu accepted', externalRunId: job.externalRunId,
    kettu: baseKettu }, 'status-mismatch')).status, 400)
  assert.equal((await rawHb({ fencingEpoch: job.fencingEpoch, leaseProof: realProof,
    version: win.state.active.version, progress: 'Kettu running', externalRunId: job.externalRunId,
    kettu: { ...baseKettu, botId: 'bot-other' } }, 'tamper-bot')).status, 400)
  assert.equal((await rawHb({ fencingEpoch: job.fencingEpoch, leaseProof: realProof,
    version: win.state.active.version, progress: 'Kettu running', externalRunId: job.externalRunId,
    kettu: { ...baseKettu, project: 'Other' } }, 'tamper-project')).status, 400)
  assert.equal((await rawHb({ fencingEpoch: job.fencingEpoch, leaseProof: realProof,
    version: win.state.active.version, progress: 'Kettu running', externalRunId: job.externalRunId,
    kettu: { ...baseKettu, sessionId: 'session-other' } }, 'tamper-session')).status, 400)
  win.status = 'delivered'
  drop = /\/submit$/
  await win.wake()
  assert.equal(win.state.status, 'in_review', win.state.error)
  const reviewed = await owner('tasks/' + first.id)
  assert.equal(reviewed.status, 'in_review')
  assert.equal(reviewed.resultNote.id, win.state.last.noteId)
  assert.ok(reviewed.deliverySummary.includes(job.externalRunId))
  assert.ok(reviewed.deliverySummary.includes('session-1'))
  assert.ok(reviewed.deliverySummary.includes(job.operationId))
  const rows = await sql('SELECT content FROM notes WHERE id=' + win.state.last.noteId)
  assert.ok(rows[0].content.includes('pinfolio-48-fixture'))
  assert.ok(rows[0].content.includes('kettu://request/' + job.externalRunId))
  assert.ok(rows[0].content.includes('kettu://session/session-1'))
  assert.ok(rows[0].content.includes('Task: ' + first.id + ' · Attempt: ' + job.attemptId + ' · ' + job.operationId))
  assert.deepEqual(await sql('SELECT tag_id FROM note_tags WHERE note_id=' + win.state.last.noteId), [])
  const submit = win.calls.filter(r => r.path.endsWith('/submit'))
  assert.equal(submit.length, 1)
  assert.equal(win.calls.at(-1).path, 'operation')
  assert.equal(win.calls.at(-1).key, submit[0].key)
  await win.wake()
  assert.equal(win.runs.length, 1)
  a.verify()
  b.verify()

  // Issue #52: delivery-blocked heartbeat metadata persists across SQLite/PG17, surfaces in Collab overview, and recovers once without re-dispatch
  {
    const d = worker('delivery-blocked')
    await d.enable()
    const blockedTask = await task('BlockedDelivery')
    d.reply = 'not valid json'
    await d.wake()
    const bJob = d.state.active
    assert.equal(bJob.taskId, blockedTask.id)
    d.status = 'delivered'
    await d.wake()
    assert.equal(d.state.status, 'unknown')
    assert.equal(d.state.active.phase, 'delivery_blocked')
    assert.equal(d.state.active.deliveryStage, 'validating')
    assert.equal(d.state.active.deliveryError, 'reply_invalid_json')
    assert.equal(d.state.active.deliveryReportStatus, 'reported')
    assert.equal(d.runs.length, 1)

    const bAttempts = await owner('tasks/' + blockedTask.id + '/attempts')
    assert.equal(bAttempts.taskVersion, bJob.taskVersion)
    assert.equal(bAttempts.attempts[0].progressSummary, 'Kettu delivered')
    assert.equal(bAttempts.attempts[0].kettu.deliveryStage, 'validating')
    assert.equal(bAttempts.attempts[0].kettu.deliveryError, 'reply_invalid_json')
    assert.ok(bAttempts.attempts[0].kettu.deliveryFailedAt)

    const collab = await owner('collab/overview')
    const issue = collab.deliveryIssues.find(x => x.taskId === blockedTask.id)
    assert.ok(issue, 'expected delivery issue in collab overview')
    assert.equal(issue.issueKind, 'delivery_blocked')
    assert.equal(issue.deliveryStage, 'validating')
    assert.equal(issue.deliveryError, 'reply_invalid_json')

    // Reject invalid delivery-blocked combinations
    const badProof = claimProofs.get(bJob.attemptId)
    assert.equal((await rawHb({ fencingEpoch: bJob.fencingEpoch, leaseProof: badProof,
      version: bJob.version, progress: 'Kettu delivered', externalRunId: bJob.externalRunId,
      kettu: { ...baseKettu, status: 'delivered', deliveryStage: 'validating' } }, 'deliv-missing-err')).status, 400)
    assert.equal((await rawHb({ fencingEpoch: bJob.fencingEpoch, leaseProof: badProof,
      version: bJob.version, progress: 'Kettu delivered', externalRunId: bJob.externalRunId,
      kettu: { ...baseKettu, status: 'delivered', deliveryStage: 'bad', deliveryError: 'reply_invalid_json' } }, 'deliv-bad-stage')).status, 400)
    assert.equal((await rawHb({ fencingEpoch: bJob.fencingEpoch, leaseProof: badProof,
      version: bJob.version, progress: 'Kettu running', externalRunId: bJob.externalRunId,
      kettu: { ...baseKettu, status: 'running', deliveryStage: 'validating', deliveryError: 'reply_invalid_json' } }, 'deliv-wrong-status')).status, 400)

    // Safe recovery: fix reply and retry delivery ONCE without re-dispatching
    d.reply = JSON.stringify({ report: 'Recovered report', evidence: 'pinfolio-52-fixture' })
    await d.action('deliver_retry')
    assert.equal(d.state.status, 'in_review', d.state.error)
    assert.equal(d.runs.length, 1)
    assert.equal((await owner('tasks/' + blockedTask.id)).status, 'in_review')
    const collabAfter = await owner('collab/overview')
    assert.ok(!collabAfter.deliveryIssues.some(x => x.taskId === blockedTask.id))
    d.verify()
  }

  for (const scenario of ['failed', 'restart', 'cancel', 'reassign', 'expired', 'epoch', 'claim-lost', 'revoke']) {
    const c = worker(scenario)
    await c.enable()
    const created = await task(scenario)
    if (scenario === 'claim-lost') drop = /queue\/claim$/
    await c.wake()
    const current = c.state.active
    assert.equal(current.taskId, created.id)
    if (scenario === 'failed') {
      c.status = 'failed'
      await c.wake()
      assert.equal(c.state.status, 'failed', c.state.error)
      assert.equal((await owner('tasks/' + created.id)).queueState, 'failed')
      c.verify()
      continue
    }
    if (scenario === 'restart') c.restart()
    if (scenario === 'cancel') await owner('tasks/' + created.id + '/attempts/cancel', { version: current.taskVersion })
    if (scenario === 'reassign') await owner('tasks/' + created.id, {
      version: current.taskVersion, assigneeKind: 'agent', assigneeId: other.id,
    }, 'PATCH')
    if (scenario === 'expired') {
      await sql("UPDATE queue_attempts SET lease_until='2020-01-01T00:00:00.000Z' WHERE id=" + current.attemptId)
      await expire()
    }
    if (scenario === 'epoch') await sql('UPDATE tasks SET queue_fencing_epoch=queue_fencing_epoch+1 WHERE id=' + created.id)
    if (scenario === 'revoke') await owner('auth/agents/' + agent.id + '/revoke', {})
    c.status = 'delivered'
    await c.wake()
    await c.wake()
    assert.equal(c.state.status, 'unknown', scenario)
    assert.equal(c.runs.length, scenario === 'claim-lost' ? 0 : 1)
    assert.equal(c.calls.filter(r => r.path === 'queue/claim').length, 1)
    assert.equal(c.calls.filter(r => r.path === 'notes' || r.path.endsWith('/submit')).length, 0)
    if (scenario === 'claim-lost') {
      assert.ok(current.attemptId)
      assert.equal(c.calls.at(-2).path, 'operation')
      assert.equal(c.calls.at(-1).path, 'queue/attempts/' + current.attemptId)
      assert.equal(current.attemptState, 'leased')
    }
    if (['cancel', 'reassign', 'revoke'].includes(scenario)) {
      if (scenario === 'revoke') assert.equal(c.state.error, 'http_401')
      await c.action('recover')
      assert.equal(c.state.mode, 'paused')
      assert.ok(!c.state.active)
    }
    if (scenario === 'epoch') assert.equal(c.state.error, 'http_409')
    await c.view()
    c.verify()
  }
}

for (const backend of ['SQLite', 'PG17']) {
  test(backend + ' · 10 idle, exclusions, race, heartbeat, review, receipts, failure, restart and fencing', async t => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dispatcher-'))
    process.env.PINBOARD_TEST_MODE = '1'
    process.env.PINBOARD_DATA = dataDir
    t.after(() => rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 }))
    if (backend === 'SQLite') {
      const { DB_PATH } = await import('../../../server/shared/infrastructure/paths.ts')
      assert.equal(DB_PATH, join(dataDir, 'pinboard.db'))
      const { db } = await import('../../../server/db.ts')
      const { createApp, container } = await import('../../../server/app.ts')
      try {
        await contract(createApp(), sql => db.prepare(sql).all(), () => container.identity.queue.expireDue())
      } finally { db.close() }
    } else {
      const { withTempPgCluster, withTestPgSchema } = await import('../../../tests/helpers/pg-test-harness.mts')
      const { createPgAppContainer } = await import('../../../server/bootstrap/pg-container.ts')
      const { createPgHonoApp } = await import('../../../server/bootstrap/pg-app.ts')
      await withTempPgCluster(config => withTestPgSchema(config, async pool => {
        assert.match((await pool.query('SHOW server_version')).rows[0].server_version, /^17\./)
        const container = await createPgAppContainer({ pool, dataDir, testMode: true, ownsPool: false })
        try {
          await contract(createPgHonoApp(container), async sql => (await pool.query(sql)).rows, () => container.identity.queue.expireDue())
        } finally { await container.close() }
      }))
    }
  })
}
