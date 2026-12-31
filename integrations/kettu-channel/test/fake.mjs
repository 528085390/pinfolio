import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import assert from 'node:assert/strict'

const source = readFileSync(new URL('../sh.kettu/main.js', import.meta.url), 'utf8')
export const origin = 'https://pinfolio.invalid'
export const channel = 'pinfolio-channel'
export const scopes = ['tasks:read', 'tasks:write', 'queue:claim', 'queue:report', 'notes:read', 'notes:write']
export const sampleToken = 'pfa_' + 'z'.repeat(43)
export const sampleProof = 'pfl_' + 'x'.repeat(43)

export function harness(network, options = {}) {
  const token = options.token ?? sampleToken
  const worker = options.worker ?? 'kettu-channel'
  const connId = options.connectionId ?? 'conn-1'
  const connection = options.connection ?? {
    id: connId,
    botId: 'bot-1',
    botName: 'Helper',
    botHandle: 'helper',
  }

  let hooks, timers, state
  const calls = []
  const statuses = []
  const inbounds = []
  const leaks = []

  const api = {
    calls,
    statuses,
    inbounds,
    leaks,
    creds: { token, worker, note: options.note ?? '' },
    credsError: null,
    inboundHandler: null,
    intercept: null,
    crashAt: null,
    taskTitle: 'Check deployment notes',
    description: 'Review service status and return evidence.',
    attemptState: 'running',
    dropNote: false,
    connection,
    get state() { return state },
    get timers() { return [...timers.values()] },
    restart,
    testConn: (conn = connection) => hooks['botChannel.test']({ channel, connection: conn }),
    start: (conn = connection) => hooks['botChannel.start']({ channel, connection: conn }),
    stop: (id = connId) => hooks['botChannel.stop']({ channel, connection: id }),
    reply: (event) => hooks['botChannel.reply']({
      channel,
      connection: connId,
      botId: connection.botId,
      botName: connection.botName,
      botHandle: connection.botHandle,
      chatId: 'pinfolio-queue',
      threadId: null,
      messageId: null,
      deliveryId: state?.active?.operationId ?? null,
      replyMode: 'full',
      payload: { status: 'done', body: 'Verified OK with evidence: server/app.ts' },
      ...event,
    }),
    view: async (locale = 'zh-CN') => {
      const page = await hooks['view.data']({ view: 'status', locale })
      safe(page)
      return page
    },
    action: (action, values = {}, row = undefined) => hooks['view.action']({ view: 'status', action, values, row }),
    verify() {
      assert.equal(leaks.length, 0, 'sensitive leak or invalid call detected: ' + JSON.stringify(leaks))
    },
  }

  function safe(value) {
    let text = ''
    try { text = typeof value === 'string' ? value : JSON.stringify(value) } catch { return }
    if (!text) return
    if (token && token.length >= 12 && text.includes(token)) leaks.push('token')
    if (text.includes(sampleProof) || /pfl_[\w-]{43}/.test(text)) leaks.push('leaseProof')
    if (/leaseProof/i.test(text)) leaks.push('leaseProofKey')
  }

  async function call(name, ...args) {
    if (name === 'storage.get') return structuredClone(state)
    if (name === 'storage.set') {
      safe(args[1])
      state = structuredClone(args[1])
      if (api.crashAt && state.active?.phase === api.crashAt) {
        api.crashAt = null
        return new Promise(() => {})
      }
      return
    }
    if (name === 'views.refresh') return
    if (name === 'bots.channelStatus') {
      safe(args[0])
      statuses.push(args[0])
      return
    }
    if (name === 'bots.credentials') {
      if (api.credsError) throw new Error(api.credsError)
      const requested = args[0]?.connection
      if (api.credsByConn && requested in api.credsByConn) return structuredClone(api.credsByConn[requested])
      return structuredClone(api.creds)
    }
    if (name === 'bots.inbound') {
      const payload = args[0]
      safe(payload)
      const record = {
        phaseAtCall: state?.active?.phase,
        payload: structuredClone(payload),
      }
      inbounds.push(record)
      if (api.inboundHandler) return api.inboundHandler(payload, record)
      return { accepted: true, action: 'routed', botId: connection.botId }
    }
    if (name === 'network.fetch') {
      const [url, init] = args
      if (!url.startsWith(origin + '/api/agent/')) leaks.push('bad_origin:' + url)
      if (init.redirect !== 'manual') leaks.push('redirect_not_manual')
      if (init.timeoutMs !== 20000) leaks.push('bad_timeout:' + init.timeoutMs)
      if (init.headers.Authorization !== 'Bearer ' + token) leaks.push('bad_auth')
      const path = url.slice((origin + '/api/agent/').length)
      if (path === 'notes') safe(init.body)
      if (init.body && (path.endsWith('/submit') || path.endsWith('/heartbeat'))) {
        const parsed = JSON.parse(init.body)
        // Strip the required top-level protocol field before checking no credentials leak into payload text.
        delete parsed.leaseProof
        safe(parsed)
      }
      calls.push({ path, method: init.method, key: init.headers['Idempotency-Key'], body: init.body ? JSON.parse(init.body) : null })
      return network(path, init, api)
    }
    leaks.push('unexpected_call:' + name)
    throw new Error('unexpected call: ' + name)
  }

  function restart() {
    hooks = {}
    timers = new Map()
    runInNewContext(source, {
      kettu: { on: (name, handler) => { hooks[name] = handler }, call },
      console: { log: safe, warn: safe, error: safe, info: safe },
      setTimeout(fn, delay) {
        const handle = Symbol('timer')
        timers.set(handle, { fn, delay })
        return handle
      },
      clearTimeout(handle) {
        timers.delete(handle)
      },
    })
  }

  restart()
  return api
}
