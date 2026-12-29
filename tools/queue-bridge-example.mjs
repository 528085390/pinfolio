#!/usr/bin/env node
/**
 * Optional pull-based external worker bridge example for Pinfolio Queue (Issue #31).
 *
 * Uses bounded exponential backoff (1s -> 30s), single-use lease proofs kept only in memory,
 * and idempotent request keys. Does not execute arbitrary shell commands and requires no
 * third-party cloud service or specific client runtime.
 *
 * Usage:
 *   PINFOLIO_URL=http://127.0.0.1:7788 PINFOLIO_TOKEN=pfa_... node tools/queue-bridge-example.mjs --worker-id worker-1 [--once] [--dry-run]
 */
import { randomUUID } from 'node:crypto'
import { parseArgs } from 'node:util'
import { call } from './agent-client.mjs'

const { values } = parseArgs({
  options: {
    'worker-id': { type: 'string', default: 'bridge-example-1' },
    once: { type: 'boolean', default: false },
    'dry-run': { type: 'boolean', default: false },
    'min-backoff-ms': { type: 'string', default: '1000' },
    'max-backoff-ms': { type: 'string', default: '30000' },
  },
})

const workerId = values['worker-id']
const minBackoffMs = Math.max(200, Number(values['min-backoff-ms']) || 1000)
const maxBackoffMs = Math.max(minBackoffMs, Number(values['max-backoff-ms']) || 30000)

let stopping = false
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { stopping = true })
}

const sleep = (ms) => new Promise(resolve => {
  if (stopping) return resolve()
  // 空闲 HTTP 连接不会保持进程存活，等待期间保留定时器引用。
  function finish() {
    clearTimeout(timer)
    clearInterval(check)
    resolve()
  }
  const timer = setTimeout(finish, ms)
  const check = setInterval(() => {
    if (stopping) finish()
  }, 100)
})

async function runOnce() {
  const page = await call('queue_list', { limit: 1 })
  const candidate = page?.items?.[0]
  if (!candidate) return { idle: true }
  if (values['dry-run']) {
    console.log(JSON.stringify({ event: 'dry_run_candidate', taskId: candidate.id, version: candidate.version }))
    return { idle: true }
  }

  const claimKey = `bridge-claim-${candidate.id}-${randomUUID()}`
  const lease = await call('queue_claim', {
    taskId: candidate.id,
    version: candidate.version,
    workerId,
    operationId: `bridge-op-${candidate.id}`,
    key: claimKey,
  })
  // Never log lease.leaseProof.
  console.log(JSON.stringify({
    event: 'claimed',
    taskId: lease.taskId,
    attemptId: lease.attemptId,
    fencingEpoch: lease.fencingEpoch,
    leaseUntil: lease.leaseUntil,
  }))

  // Replace this placeholder with your own domain handler.
  let attemptVersion = lease.version
  const hb = await call('queue_heartbeat', {
    id: lease.attemptId,
    fencingEpoch: lease.fencingEpoch,
    leaseProof: lease.leaseProof,
    version: attemptVersion,
    taskVersion: lease.taskVersion,
    progress: 'example worker processing',
    checkpointRef: 'step:1',
    key: `bridge-hb-${lease.attemptId}-${randomUUID()}`,
  })
  attemptVersion = hb.version

  const submitted = await call('queue_submit', {
    id: lease.attemptId,
    fencingEpoch: lease.fencingEpoch,
    leaseProof: lease.leaseProof,
    version: attemptVersion,
    taskVersion: lease.taskVersion,
    summary: `Handled by bridge example (${workerId})`,
    key: `bridge-submit-${lease.attemptId}-${randomUUID()}`,
  })
  console.log(JSON.stringify({
    event: 'submitted',
    taskId: submitted.taskId,
    attemptId: submitted.attemptId,
    status: submitted.status,
  }))
  return { idle: false }
}

async function main() {
  let backoffMs = minBackoffMs
  while (!stopping) {
    try {
      const outcome = await runOnce()
      backoffMs = minBackoffMs
      if (values.once) break
      if (outcome.idle) await sleep(minBackoffMs)
    } catch (err) {
      console.error(JSON.stringify({
        event: 'bridge_error',
        code: err?.detail?.code ?? 'error',
        backoffMs,
      }))
      if (values.once) {
        process.exitCode = err?.exit ?? 1
        break
      }
      await sleep(backoffMs)
      backoffMs = Math.min(maxBackoffMs, backoffMs * 2)
    }
  }
}

await main()
