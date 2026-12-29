import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

type RunningServer = {
  baseUrl: string
  stop: () => Promise<void>
}

async function startNodeServer(dataDir: string): Promise<RunningServer> {
  const script = `
    import { serve } from '@hono/node-server'
    const { createApp } = await import('./server/app.js')
    const app = createApp()
    const srv = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, info => {
      console.log('PORT=' + info.port)
    })
    process.on('SIGTERM', () => srv.close(() => process.exit(0)))
  `
  const proc = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: resolve('.'),
    env: { ...process.env, PINBOARD_DATA: dataDir, PINBOARD_TEST_MODE: '1', QUEUE_EXPIRY_SCAN: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const baseUrl = await new Promise<string>((ok, fail) => {
    let buf = ''
    const timer = setTimeout(() => fail(new Error('server timeout: ' + buf)), 15_000)
    proc.stdout.on('data', chunk => {
      buf += chunk.toString()
      const m = /PORT=(\d+)/.exec(buf)
      if (m) {
        clearTimeout(timer)
        ok(`http://127.0.0.1:${m[1]}`)
      }
    })
    proc.stderr.on('data', chunk => { buf += chunk.toString() })
    proc.on('exit', code => { clearTimeout(timer); fail(new Error('exited ' + code + ': ' + buf)) })
  })
  return {
    baseUrl,
    stop: () => new Promise<void>(resolveStop => {
      proc.stdout?.destroy()
      proc.stderr?.destroy()
      if (proc.exitCode !== null) return resolveStop()
      const timer = setTimeout(() => { try { proc.kill('SIGKILL') } catch {}; resolveStop() }, 1500)
      timer.unref()
      proc.once('exit', () => { clearTimeout(timer); resolveStop() })
      try { proc.kill('SIGKILL') } catch { clearTimeout(timer); resolveStop() }
    }),
  }
}

async function jsonReq(baseUrl: string, path: string, opts: { method?: string; cookie?: string; token?: string; key?: string; body?: unknown } = {}) {
  const res = await fetch(baseUrl + '/api/' + path, {
    method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
    headers: {
      'Content-Type': 'application/json',
      ...(opts.cookie ? { Cookie: opts.cookie } : {}),
      ...(opts.token ? { Authorization: 'Bearer ' + opts.token } : {}),
      ...(opts.key ? { 'Idempotency-Key': opts.key } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  })
  return { status: res.status, data: await res.json() as any }
}

test('Dual-process SQLite WAL: lost claim response, restart recovery, and epoch fencing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'queue-dual-'))
  const servers: RunningServer[] = []
  const launch = async () => {
    const s = await startNodeServer(dir)
    servers.push(s)
    return s
  }

  try {
    const srv1 = await launch()
    const srv2 = await launch()
    // Setup via process 1
    const setupRes = await fetch(srv1.baseUrl + '/api/auth/setup', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'dual-proc-password-123' }),
    })
    assert.equal(setupRes.status, 200)
    const cookie = setupRes.headers.get('set-cookie')!.split(';')[0]

    const issued = await jsonReq(srv1.baseUrl, 'auth/agents', {
      cookie,
      body: {
        name: 'dual-worker',
        scopes: ['tasks:read', 'tasks:write', 'queue:claim', 'queue:report'],
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
    })
    assert.equal(issued.status, 201)
    const token = issued.data.token

    const created = await jsonReq(srv1.baseUrl, 'tasks', {
      cookie,
      body: { title: 'Dual Process Task', assigneeKind: 'agent', assigneeId: issued.data.id, queueEnabled: true, queueLeaseTtlS: 60 },
    })
    assert.equal(created.status, 201)
    const taskId = created.data.id

    // Process 1 claims task (simulating client losing response before saving leaseProof)
    const lostClaim = await jsonReq(srv1.baseUrl, 'agent/queue/claim', {
      token, key: 'lost-claim-key-1',
      body: { taskId, workerId: 'worker-alpha', operationId: 'op-dual-1' },
    })
    assert.equal(lostClaim.status, 200)
    const alphaLeaseProof = lostClaim.data.leaseProof

    // Process 2 answers operation_status with original key (NO plaintext leaseProof, state=committed)
    const opCheck = await jsonReq(srv2.baseUrl, 'agent/operation', { token, key: 'lost-claim-key-1' })
    assert.equal(opCheck.status, 200)
    assert.equal(opCheck.data.state, 'committed')
    assert.equal(opCheck.data.attemptId, lostClaim.data.attemptId)
    assert.equal(opCheck.data.attemptState, 'leased')
    assert.equal(opCheck.data.leaseProof, undefined)

    // Process 2 rejects second concurrent claim during active lease
    const dupClaim = await jsonReq(srv2.baseUrl, 'agent/queue/claim', {
      token, key: 'second-claim-key',
      body: { taskId, workerId: 'worker-beta' },
    })
    assert.equal(dupClaim.status, 409)

    // Stop Process 1 and start Process 3 (full restart against same SQLite WAL)
    await srv1.stop()
    const srv3 = await launch()

    // Persisted attempt survives restart cleanly on Process 3
    const afterRestart = await jsonReq(srv3.baseUrl, `tasks/${taskId}/attempts`, { cookie })
    assert.equal(afterRestart.status, 200)
    assert.equal(afterRestart.data.activeAttempt.id, lostClaim.data.attemptId)
    assert.equal(afterRestart.data.queueFencingEpoch, 1)

    // Force lease expiration in SQLite directly (simulating power-loss timeout)
    const directDb = new DatabaseSync(join(dir, 'pinboard.db'))
    directDb.exec(`UPDATE queue_attempts SET lease_until='2020-01-01T00:00:00.000Z' WHERE id=${lostClaim.data.attemptId}`)
    directDb.close()

    // Owner explicitly releases expired lease on Process 2
    const rel = await jsonReq(srv2.baseUrl, `tasks/${taskId}/attempts/release`, {
      cookie, body: { version: afterRestart.data.taskVersion, reason: 'worker-alpha lost power' },
    })
    assert.equal(rel.status, 200)
    assert.equal(rel.data.queueState, 'queued')

    // Worker Beta claims new epoch on Process 3
    const betaClaim = await jsonReq(srv3.baseUrl, 'agent/queue/claim', {
      token, key: 'beta-claim-key',
      body: { taskId, workerId: 'worker-beta' },
    })
    assert.equal(betaClaim.status, 200)
    assert.equal(betaClaim.data.attemptNo, 2)
    assert.ok(betaClaim.data.fencingEpoch > lostClaim.data.fencingEpoch)
    assert.equal(betaClaim.data.operationId, 'op-dual-1')

    // Late heartbeat/submit from Worker Alpha on Process 2 MUST be fenced (409)
    const staleHb = await jsonReq(srv2.baseUrl, `agent/queue/attempts/${lostClaim.data.attemptId}/heartbeat`, {
      token, key: 'alpha-stale-hb',
      body: { fencingEpoch: lostClaim.data.fencingEpoch, leaseProof: alphaLeaseProof, version: 1, progress: 'zombie' },
    })
    assert.equal(staleHb.status, 409)

    // Worker Beta submits deliverable on Process 3 -> in_review
    const betaSub = await jsonReq(srv3.baseUrl, `agent/queue/attempts/${betaClaim.data.attemptId}/submit`, {
      token, key: 'beta-sub-1',
      body: { fencingEpoch: betaClaim.data.fencingEpoch, leaseProof: betaClaim.data.leaseProof, version: 1, taskVersion: betaClaim.data.taskVersion, summary: 'recovered by beta' },
    })
    assert.equal(betaSub.status, 200)
    assert.equal(betaSub.data.status, 'in_review')
  } finally {
    await Promise.all(servers.map(s => s.stop()))
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
