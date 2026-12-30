import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync, backup } from 'node:sqlite'
import { promisify } from 'node:util'
import { serve } from '@hono/node-server'
import { runQueueContract } from './queue-contract.mts'

const execFileAsync = promisify(execFile)

test('SQLite v22->v25 upgrade, queue contract, dual-process restart recovery, CLI/MCP, and 500-note/60-task check', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'queue-sqlite-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  process.env.PINBOARD_DATA = dir
  process.env.PINBOARD_TEST_MODE = '1'

  const { migrate, MIGRATIONS } = await import('../../server/migrations.js')
  const { DB_PATH } = await import('../../server/shared/infrastructure/paths.js')
  assert.equal(DB_PATH, join(dir, 'pinboard.db'))

  // Upgrade from v22 -> v25 preserving existing rows
  const old = new DatabaseSync(':memory:')
  migrate(old, MIGRATIONS.filter(m => m.version <= 22))
  assert.equal(old.prepare('PRAGMA user_version').get()?.user_version, 22)
  old.exec(`INSERT INTO tasks(title,created_by_kind,created_by_id,created_at,updated_at)
    VALUES('legacy-task','owner','owner','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`)
  await backup(old, DB_PATH)
  old.close()

  const { db } = await import('../../server/db.js')
  const { createApp, container } = await import('../../server/app.js')
  const { verifyQueueSnapshot } = await import('../../server/schema/queue-attempts.js')
  try {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 28)
    const legacyRow = db.prepare("SELECT queue_enabled, queue_policy, queue_state FROM tasks WHERE title='legacy-task'").get() as any
    assert.equal(legacyRow.queue_enabled, 0)
    assert.equal(legacyRow.queue_policy, 'manual_only')
    assert.equal(legacyRow.queue_state, 'idle')

    const app = createApp()
    await runQueueContract({
      app,
      sql: async sql => db.prepare(sql).all() as Record<string, unknown>[],
      expireDue: () => container.identity.queue.expireDue(),
    })

    verifyQueueSnapshot(db)

    // Backup & restore snapshot check
    const copyPath = join(dir, 'queue-backup.db')
    await backup(db, copyPath)
    const restored = new DatabaseSync(copyPath)
    try {
      verifyQueueSnapshot(restored)
      assert.deepEqual(
        restored.prepare('SELECT id,task_id,fencing_epoch,state FROM queue_attempts ORDER BY id').all(),
        db.prepare('SELECT id,task_id,fencing_epoch,state FROM queue_attempts ORDER BY id').all(),
      )
    } finally {
      restored.close()
    }

    // Synthetic scale check: 500 notes + 60 tasks
    const nowIso = new Date().toISOString()
    db.exec('BEGIN IMMEDIATE')
    const insNote = db.prepare('INSERT INTO notes(content,created_at,updated_at) VALUES (?,?,?)')
    for (let i = 0; i < 500; i++) insNote.run(`synthetic note #${i}`, nowIso, nowIso)
    const insTask = db.prepare('INSERT INTO tasks(title,created_by_kind,created_by_id,assignee_kind,assignee_id,queue_enabled,queue_state,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
    for (let i = 0; i < 60; i++) insTask.run(`synthetic task #${i}`, 'owner', 'owner', 'agent', '1', 1, 'queued', nowIso, nowIso)
    db.exec('COMMIT')

    const t0 = performance.now()
    const notesRes = await app.request('/api/agent/queue/available?limit=50', {
      headers: { Authorization: 'Bearer invalid' },
    })
    assert.equal(notesRes.status, 401)
    const availStart = performance.now()
    const scaleRows = await container.identity.queue.available(1, { limit: 50 })
    const availMs = performance.now() - availStart
    const memMb = Math.round(process.memoryUsage().heapUsed / (1024 * 1024) * 10) / 10
    assert.equal(scaleRows.items.length, 50)
    assert.ok(scaleRows.nextCursor !== null)
    console.log(`[queue-scale] 500 notes + 60 tasks available(limit=50): ${availMs.toFixed(2)}ms (heapUsed=${memMb}MiB, setupCheck=${(performance.now() - t0).toFixed(2)}ms)`)

    // SQL 语句级核验：claim 仅查一次最后 attempt（合并 attempt_no/operation_id），steady-state heartbeat 跳过无变化 UPDATE tasks
    const { sqliteQueue } = await import('../../server/contexts/queue/infrastructure/queue-store.js')
    const { createHash } = await import('node:crypto')
    const seenSql: string[] = []
    const spyQ = sqliteQueue(
      (sql, args) => {
        seenSql.push(sql)
        return db.prepare(sql).all(...args.map((v) => (typeof v === 'boolean' ? Number(v) : v))) as Record<string, unknown>[]
      },
      (fn) => {
        db.exec('BEGIN IMMEDIATE')
        try { const r = fn(); db.exec('COMMIT'); return r } catch (e) { db.exec('ROLLBACK'); throw e }
      },
    )
    const spyTaskId = Number(db.prepare(
      `INSERT INTO tasks(title,created_by_kind,created_by_id,assignee_kind,assignee_id,queue_enabled,queue_state,created_at,updated_at)
       VALUES ('spy-q','owner','owner','agent','1',1,'queued',?,?)`,
    ).run(nowIso, nowIso).lastInsertRowid)
    const proof = 'pfl_' + 'x'.repeat(43)
    const leaseIdHash = createHash('sha256').update(proof).digest('hex')
    seenSql.length = 0
    const spyClaim = await spyQ.claim({
      agentId: 1, taskId: spyTaskId, version: undefined, workerId: 'spy-w', operationId: undefined, leaseProof: proof, leaseIdHash,
      key: { keyHash: createHash('sha256').update('spy-c1').digest('hex'), inputHash: createHash('sha256').update('i1').digest('hex') },
      requestId: 'spy-req-c1',
    })
    const attemptLookupCount = seenSql.filter((s) => /FROM queue_attempts WHERE task_id = \?/i.test(s) && !/state IN/i.test(s)).length
    assert.equal(attemptLookupCount, 1, `claim 只应查 1 次最近 attempt，实际:\n${seenSql.join('\n')}`)

    seenSql.length = 0
    const hb1 = await spyQ.heartbeat({
      agentId: 1, attemptId: Number(spyClaim.result.attemptId), fencingEpoch: Number(spyClaim.result.fencingEpoch),
      leaseProof: proof, leaseIdHash, version: 1, taskVersion: undefined, progress: 'first',
      checkpointRef: undefined, externalRunId: undefined,
      key: { keyHash: createHash('sha256').update('spy-hb1').digest('hex'), inputHash: createHash('sha256').update('ih1').digest('hex') },
      requestId: 'spy-req-hb1',
    })
    assert.equal(seenSql.filter((s) => /UPDATE tasks SET queue_state='running'/i.test(s)).length, 1, '首次心跳应将 queue_state 更新为 running')

    seenSql.length = 0
    await spyQ.heartbeat({
      agentId: 1, attemptId: Number(spyClaim.result.attemptId), fencingEpoch: Number(spyClaim.result.fencingEpoch),
      leaseProof: proof, leaseIdHash, version: Number(hb1.result.version), taskVersion: undefined, progress: 'second',
      checkpointRef: undefined, externalRunId: undefined,
      key: { keyHash: createHash('sha256').update('spy-hb2').digest('hex'), inputHash: createHash('sha256').update('ih2').digest('hex') },
      requestId: 'spy-req-hb2',
    })
    assert.equal(seenSql.filter((s) => /UPDATE tasks SET queue_state='running'/i.test(s)).length, 0, '已为 running 时纯心跳应跳过无变化 UPDATE tasks')
  } finally {
    db.close()
  }
})

test('CLI + MCP + bridge example end-to-end against real HTTP SQLite server', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'queue-clients-'))
  const port = 0
  const envBase = { ...process.env, PINBOARD_DATA: dir, PINBOARD_TEST_MODE: '1', QUEUE_EXPIRY_SCAN: '0' }
  const serverScript = `
    import { serve } from '@hono/node-server'
    const { createApp } = await import('./server/app.js')
    const app = createApp()
    const srv = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: ${port} }, info => {
      console.log('PORT=' + info.port)
    })
    process.on('SIGTERM', () => srv.close(() => process.exit(0)))
  `
  const { spawn } = await import('node:child_process')
  const proc = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', serverScript], {
    cwd: resolve('.'),
    env: envBase,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const stopProc = () => new Promise<void>(done => {
    proc.stdout?.destroy()
    proc.stderr?.destroy()
    if (proc.exitCode !== null) return done()
    const timer = setTimeout(() => { try { proc.kill('SIGKILL') } catch {}; done() }, 1500)
    timer.unref()
    proc.once('exit', () => { clearTimeout(timer); done() })
    try { proc.kill('SIGKILL') } catch { clearTimeout(timer); done() }
  })
  try {

  const baseUrl = await new Promise<string>((ok, fail) => {
    let buf = ''
    const timer = setTimeout(() => fail(new Error('server start timeout: ' + buf)), 15_000)
    proc.stdout.on('data', chunk => {
      buf += chunk.toString()
      const m = /PORT=(\d+)/.exec(buf)
      if (m) {
        clearTimeout(timer)
        ok(`http://127.0.0.1:${m[1]}`)
      }
    })
    proc.stderr.on('data', chunk => { buf += chunk.toString() })
    proc.on('exit', code => { clearTimeout(timer); fail(new Error('server exited ' + code + ': ' + buf)) })
  })

  // Setup owner session & issue agent token
  const setup = await fetch(baseUrl + '/api/auth/setup', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'cli-queue-password-123' }),
  })
  assert.equal(setup.status, 200)
  const cookie = setup.headers.get('set-cookie')!.split(';')[0]
  const issued = await (await fetch(baseUrl + '/api/auth/agents', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({
      name: 'cli-worker',
      scopes: ['tasks:read', 'tasks:write', 'queue:claim', 'queue:report'],
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    }),
  })).json() as { id: number; token: string }

  const mkTask = async (title: string) => (await (await fetch(baseUrl + '/api/tasks', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ title, assigneeKind: 'agent', assigneeId: issued.id, queueEnabled: true }),
  })).json() as { id: number })

  const t1 = await mkTask('CLI Queue Task')
  const t2 = await mkTask('Bridge Queue Task')

  const cliEnv = { ...process.env, PINFOLIO_URL: baseUrl, PINFOLIO_TOKEN: issued.token }
  const runCli = async (args: string[], extraEnv = {}) => {
    const { stdout } = await execFileAsync(process.execPath, ['tools/pinfolio.mjs', ...args], { env: { ...cliEnv, ...extraEnv } })
    return JSON.parse(stdout.trim())
  }

  const list = await runCli(['queue', 'list', '--json'])
  assert.equal(list.items.length, 2)

  const claimed = await runCli(['queue', 'claim', '--task-id', String(t1.id), '--worker-id', 'cli-w1', '--key', 'cli-claim-1', '--json'])
  assert.equal(claimed.taskId, t1.id)
  assert.match(claimed.leaseProof, /^pfl_/)

  // Pass lease proof via env var (not shell arg)
  const hb = await runCli([
    'queue', 'heartbeat', String(claimed.attemptId),
    '--epoch', String(claimed.fencingEpoch),
    '--version', String(claimed.version),
    '--progress', 'working via CLI',
    '--checkpoint', 'cli:1',
    '--key', 'cli-hb-1', '--json',
  ], { PINFOLIO_LEASE_PROOF: claimed.leaseProof })
  assert.equal(hb.state, 'running')

  const sub = await runCli([
    'queue', 'submit', String(claimed.attemptId),
    '--epoch', String(claimed.fencingEpoch),
    '--version', String(hb.version),
    '--task-version', String(claimed.taskVersion),
    '--summary', 'CLI deliverable complete',
    '--key', 'cli-sub-1', '--json',
  ], { PINFOLIO_LEASE_PROOF: claimed.leaseProof })
  assert.equal(sub.status, 'in_review')

  // Bridge example runs once and claims+submits task 2
  const { stdout: bridgeOut } = await execFileAsync(process.execPath, [
    'tools/queue-bridge-example.mjs', '--worker-id', 'bridge-w1', '--once',
  ], { env: cliEnv })
  assert.match(bridgeOut, /"event":"claimed"/)
  assert.match(bridgeOut, /"event":"submitted"/)
  assert.ok(!bridgeOut.includes('pfl_'), 'bridge output must not log leaseProof')

  // Verify task 2 reached in_review
  const t2Detail = await (await fetch(baseUrl + `/api/tasks/${t2.id}`, { headers: { Cookie: cookie } })).json() as any
  assert.equal(t2Detail.status, 'in_review')

  // Verify MCP stdio exposes queue_* tools
  const mcpMessages = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
  ].map(m => JSON.stringify(m)).join('\n') + '\n'
  const mcpOut = await new Promise<string>((ok, fail) => {
    const mcp = spawn(process.execPath, ['tools/pinfolio-mcp.mjs'], { env: cliEnv, stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    mcp.stdout.on('data', c => { out += c.toString() })
    mcp.on('error', fail)
    mcp.on('close', () => ok(out))
    mcp.stdin.end(mcpMessages)
  })
  const lines = mcpOut.trim().split('\n').map(l => JSON.parse(l))
  const toolNames = lines.find(l => l.id === 2).result.tools.map((x: any) => x.name)
  for (const name of ['queue_list', 'queue_claim', 'queue_get', 'queue_heartbeat', 'queue_fail', 'queue_submit']) {
    assert.ok(toolNames.includes(name), `missing MCP tool: ${name}`)
  }
  void serve
  } finally {
    await stopProc()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
