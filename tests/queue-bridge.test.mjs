import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const bridge = fileURLToPath(new URL('../tools/queue-bridge-example.mjs', import.meta.url))
const preload = new URL('./helpers/queue-bridge-preload.mjs', import.meta.url)
const windows = process.platform === 'win32'

// 部分 Windows 主机的动态端口范围包含 fetch 禁用的端口（如 6697）。
async function listen(server) {
  for (let attempt = 1; ; attempt++) {
    server.listen(randomInt(49152, 65536), '127.0.0.1')
    try {
      await once(server, 'listening')
      return
    } catch (err) {
      if (attempt >= 10 || !['EADDRINUSE', 'EACCES'].includes(err.code)) throw err
    }
  }
}

async function runBridge(t, {
  connection = 'close', failures = [], items = [], args = [], min = 200,
  stopAfter, signal = 'SIGTERM', exit = 0,
}) {
  const requests = []
  let stopTimer, sentAt
  const server = createServer((req, res) => {
    requests.push({ at: performance.now(), route: req.method + ' ' + req.url })
    const failed = failures.includes(requests.length)
    res.writeHead(failed ? 503 : 200, { Connection: connection, 'Content-Type': 'application/json' })
    res.end(JSON.stringify(failed ? {} : { items }))
    if (requests.length === stopAfter) {
      stopTimer = setTimeout(() => {
        sentAt = performance.now()
        if (windows) child.send(signal)
        else child.kill(signal)
      }, stopAfter === 1 ? 150 : 25)
    }
  })
  await listen(server)
  t.after(() => {
    clearTimeout(stopTimer)
    server.close()
    server.closeAllConnections()
  })

  const child = spawn(process.execPath, [
    ...(stopAfter ? ['--import', preload.href] : []),
    bridge, '--min-backoff-ms', String(min), '--max-backoff-ms', '500', ...args,
  ], {
    env: {
      PINFOLIO_URL: 'http://127.0.0.1:' + server.address().port,
      PINFOLIO_TOKEN: 'pfa_' + 'x'.repeat(43),
    },
    stdio: windows && stopAfter ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'],
    windowsHide: true, timeout: 10000, killSignal: 'SIGKILL',
  })
  let stdout = '', stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  const [code, killedBy] = await once(child, 'close')
  const gaps = requests.slice(1).map(({ at }, i) => Math.round(at - requests[i].at))
  const stopMs = sentAt && Math.round(performance.now() - sentAt)
  t.diagnostic(JSON.stringify({ requests: requests.length, gaps, stopMs, code, killedBy }))
  assert.equal(code, exit, `exit ${code} (${killedBy}): ${stderr}`)
  assert.doesNotMatch(stderr, /unsettled top-level await/i)
  assert.equal(requests.length, stopAfter ?? 1)
  for (const { route } of requests) assert.equal(route, 'GET /api/agent/queue/available?limit=1')
  if (stopAfter) assert.ok(stopMs < 2000, 'worker must stop promptly and release both timers')
  return { gaps, stdout, stderr }
}

for (const connection of ['close', 'keep-alive']) {
  test(`empty queue polls for three intervals with Connection: ${connection}`, async t => {
    const { gaps, stderr } = await runBridge(t, { connection, stopAfter: 4 })
    assert.equal(stderr, '')
    assert.ok(gaps.every(ms => ms >= 180), 'empty polls must wait for the configured interval')
  })
}

test('503 retries, resumes idle polling and resets bounded exponential backoff', async t => {
  const { gaps, stderr } = await runBridge(t, { failures: [1, 4, 5, 6, 8], stopAfter: 9 })
  const errors = stderr.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(errors, [200, 200, 400, 500, 200].map(backoffMs => ({
    event: 'bridge_error', code: 'http_503', backoffMs,
  })))
  const waits = [200, 200, 200, 200, 400, 500, 200, 200]
  assert.ok(gaps.every((ms, i) => ms >= waits[i] - 20), 'honour idle and backoff delays')
})

for (const signal of ['SIGINT', 'SIGTERM']) {
  for (const failed of [false, true]) {
    test(`${signal} interrupts a long ${failed ? 'backoff' : 'idle'} wait`, async t => {
      const { stderr } = await runBridge(t, { signal, failures: failed ? [1] : [], min: 5000, stopAfter: 1 })
      if (failed) assert.equal(JSON.parse(stderr).backoffMs, 5000)
      else assert.equal(stderr, '')
    })
  }
}

test('--once exits after one empty poll', async t => {
  const { stderr } = await runBridge(t, { args: ['--once'] })
  assert.equal(stderr, '')
})

test('--once reports a 503 without retrying', async t => {
  const { stderr } = await runBridge(t, { args: ['--once'], failures: [1], exit: 1 })
  assert.equal(JSON.parse(stderr).code, 'http_503')
})

test('--once --dry-run prints the candidate without claiming it', async t => {
  const { stdout } = await runBridge(t, { args: ['--once', '--dry-run'], items: [{ id: 42, version: 3 }] })
  assert.deepEqual(JSON.parse(stdout), { event: 'dry_run_candidate', taskId: 42, version: 3 })
})
