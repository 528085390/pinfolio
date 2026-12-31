import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import assert from 'node:assert/strict'

const source = readFileSync(new URL('../sh.kettu/main.js', import.meta.url), 'utf8')
const origin = 'https://pinfolio.invalid'
const fields = names => Object.fromEntries(names.map(k => [k, { type: 'string' }]))
const binding = { bot: 'bot-test', project: 'scope' }
export const scopes = ['tasks:read', 'tasks:write', 'queue:claim', 'queue:report', 'notes:read', 'notes:write']
export const sample = 'pfa_' + 'z'.repeat(43)
export const reply = JSON.stringify({ report: 'Independent trial', evidence: 'pinfolio-48-fixture' })

// 走真实入口事件，模拟重启时仅保留普通 storage。测试日志不打印请求体和异常。
export function harness(network, token = sample, worker = 'worker') {
  let hooks, timers, state
  const calls = []
  const leaks = []
  const api = {
    calls, runs: [], settings: { origin, worker }, status: 'running', reply, botState: 'idle',
    botSessionId: 'session-1', readSessionId: undefined,
    botMeta: { id: binding.bot, name: 'Trial' },
    projectMeta: { projectKey: binding.project, projectName: 'Trial' },
    taskTitle: 'Fixture',
    tools: [
      { name: 'list_bots', inputSchema: { properties: fields(['host']) } },
      { name: 'handoff_to_bot', inputSchema: { properties: fields(['bot', 'text', 'host', 'title']), required: ['bot', 'text'] } },
      { name: 'read_bot_work', inputSchema: { properties: fields(['botId', 'requestId']) } },
    ].map(t => ({ ...t, needsSession: false, permission: 'bots.manage' })),
    get state() { return state },
    get timers() { return [...timers.values()] },
    restart, wake: () => hooks['background.wake']({ name: 'default' }),
    change: () => hooks['settings.changed']({ key: 'token', secret: true, value: null }),
    view: async () => {
      const page = await hooks['view.data']({ view: 'dispatcher', locale: 'zh-CN' })
      safe(page)
      return page
    },
    action: (action, values = binding) => hooks['view.action']({ view: 'dispatcher', action, values }),
    async enable(values = binding) {
      await api.action('bind', values)
      assert.equal(state.mode, 'dry_run')
      await api.action('enable', values)
      assert.equal(state.mode, 'auto')
    },
    verify() { assert.equal(leaks.length, 0, 'sensitive output or invalid calls') },
  }
  function safe(value) {
    const text = JSON.stringify(value)
    if (text.includes(token) || /pfl_[\w-]{43}|leaseProof/.test(text)) leaks.push(true)
  }
  async function call(name, ...args) {
    if (name === 'storage.get') return structuredClone(state)
    if (name === 'storage.set') {
      safe(args[1])
      state = structuredClone(args[1])
      if (state.active?.phase === api.crashAt && api.crashAt) {
        api.crashAt = null
        return new Promise(() => {})
      }
      return
    }
    if (name === 'settings.get') return api.settings[args[0]]
    if (name === 'settings.secret') return token
    if (name === 'views.refresh') return
    if (name === 'workspace.bots') return { bots: [{ ...api.botMeta, state: api.botState, working: 0, needsUser: 0 }] }
    if (name === 'workspace.projects') return { projects: [api.projectMeta] }
    if (name === 'tools.list') return { tools: api.tools }
    if (name === 'network.fetch') {
      const [url, init] = args
      if (!url.startsWith(origin + '/api/agent/') || init.redirect !== 'manual' ||
          init.headers.Authorization !== 'Bearer ' + token) leaks.push(true)
      const path = url.slice((origin + '/api/agent/').length)
      if (path === 'notes') safe(init.body)
      calls.push({ path, key: init.headers['Idempotency-Key'] })
      return network(path, init)
    }
    if (name === 'tools.call') {
      safe(args)
      const [tool, input, options] = args
      if (options.project !== api.projectMeta.projectKey || 'session' in options) leaks.push(true)
      if (tool === 'list_bots') return { failed: false, data: { bots: api.local ?? [{ id: api.botMeta.id, agentId: 'trial' }] } }
      if (tool === 'handoff_to_bot') {
        if (state.active?.phase !== 'dispatch_intent' || input.host !== 'local' || input.bot !== api.botMeta.id ||
          !['taskId=', 'attemptId=', 'operationId=', '审批'].every(k => input.text.includes(k))) leaks.push(true)
        const id = 'request-' + (api.runs.length + 1)
        api.runs.push({ id, title: input.title, botId: input.bot })
        if (api.handoff) return api.handoff()
        return { failed: false, data: { requestId: id, botSessionId: api.botSessionId } }
      }
      if (tool !== 'read_bot_work' || input.botId !== api.botMeta.id) leaks.push(true)
      if (!input.requestId) return { failed: false, data: { requests: api.runs } }
      const r = api.runs.find(r => r.id === input.requestId)
      const sessionId = api.readSessionId !== undefined ? api.readSessionId : undefined
      return { failed: !r, data: { request: { ...r, status: api.status, ...(sessionId !== undefined ? { sessionId } : {}) }, reply: api.reply, reply_cut: api.cut } }
    }
    leaks.push(true)
    throw new Error('unexpected call')
  }
  function restart() {
    hooks = {}
    timers = new Map()
    runInNewContext(source, {
      kettu: { on: (name, handler) => { hooks[name] = handler }, call },
      console: { log: safe, warn: safe, error: safe },
      setTimeout(fn, delay) { timers.set(fn, { fn, delay }); return fn },
      clearTimeout(fn) { timers.delete(fn) },
    })
  }
  restart()
  return api
}
