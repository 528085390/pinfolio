import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { serve } from '@hono/node-server'
import type { Hono } from 'hono'

export function clientRunner(url: string, dir?: string, bundled = false) {
  return function run(args: string[], token: string | undefined, input = '', mcp = false, origin = url) {
    return new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [(bundled ? 'dist/' : 'tools/') + (mcp ? 'pinfolio-mcp.mjs' : 'pinfolio.mjs'), ...args], {
        env: { ...process.env, PINFOLIO_URL: origin, PINFOLIO_TOKEN: token, XDG_CONFIG_HOME: dir },
        timeout: 20000,
      })
      let out = '', err = ''
      child.stdout.on('data', chunk => { out += chunk })
      child.stderr.on('data', chunk => { err += chunk })
      child.once('error', reject)
      child.once('close', code => resolve({ code, out, err }))
      child.stdin.end(input)
    })
  }
}

export async function checkInboxClients(app: Hono, inbox: string, reader: string, restrict: () => Promise<unknown>) {
  let lose = true
  const server = serve({ port: 0, hostname: '127.0.0.1', fetch: async req => {
    const res = await app.fetch(req)
    if (lose && res.status === 201 && req.headers.get('idempotency-key') === 'lost-inbox') {
      lose = false
      return new Response('{}', { status: 201 })
    }
    return res
  } })
  try {
    await new Promise<void>(resolve => server.once('listening', resolve))
    const addr = server.address()
    assert.ok(addr && typeof addr === 'object')
    const run = clientRunner('http://127.0.0.1:' + addr.port)
    const rpc = (method: string, id?: number, params?: unknown) => JSON.stringify({ jsonrpc: '2.0', method, id, params })
    const add = ['inbox', 'add', 'https://example.org/', '--key', 'lost-inbox', '--tags', 'reference', '--json']
    assert.equal((await run(add, reader)).code, 3)
    assert.equal(JSON.parse((await run(add, inbox)).err).code, 'unconfirmed')
    const saved = JSON.parse((await run(add, inbox)).out)
    assert.equal(saved.deduplicated, false)
    assert.equal(JSON.parse((await run(['inbox', 'list', '--tag', 'reference'], inbox)).out).items[0].id, saved.id)
    assert.equal(JSON.parse((await run(['inbox', 'get', String(saved.id)], inbox)).out).content, add[2])
    assert.equal(JSON.parse((await run(['operations', 'status', '--key', 'lost-inbox'], inbox)).out).id, saved.id)
    const messages = [rpc('initialize', 1, { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {} }),
      rpc('notifications/initialized'), rpc('tools/list', 2),
      ...[['inbox_capture', { content: 'new', key: 'mcp', tags: ['ref'] }], ['inbox_list', { tag: 'ref' }],
        ['inbox_get', { id: saved.id }], ['operation_status', { key: 'mcp' }]].map(([name, args], i) =>
        rpc('tools/call', 3 + i, { name, arguments: args }))].join('\n') + '\n'
    async function inboxSession() {
      const result = await run([], inbox, messages, true)
      assert.equal(result.code, 0)
      return result.out.trim().split('\n').map(line => JSON.parse(line).result)
    }
    const replies = await inboxSession()
    assert.deepEqual(replies[1].tools.map((tool: any) => tool.name), ['inbox_capture', 'inbox_list', 'inbox_get', 'operation_status'])
    const [write, list, get, operation] = replies.slice(2).map(reply => JSON.parse(reply.content[0].text))
    assert.equal(list.items[0].id, write.id)
    assert.equal(operation.id, write.id)
    assert.equal(get.id, saved.id)
    await restrict()
    const restricted = await inboxSession()
    assert.deepEqual(restricted[1].tools.map((tool: any) => tool.name), ['inbox_list', 'inbox_get'])
    assert.ok(restricted[2].isError && restricted[5].isError)
  } finally { await new Promise<void>(done => server.close(() => done())) }
}
