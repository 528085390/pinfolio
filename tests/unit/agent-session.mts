import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { serve } from '@hono/node-server'
import type { Hono } from 'hono'
import { clientRunner } from './inbox-clients.mts'

// 同一个 stdio 进程逐次读回响应，下一次请求使用真实 ID、游标和当前授权。
export async function withAgentSession(app: Hono, token: string, check: (session: {
  cli: (...args: string[]) => ReturnType<ReturnType<typeof clientRunner>>
  rpc: (method: string, params?: object) => Promise<any>
  call: (name: string, args?: object, error?: string) => Promise<any>
}) => Promise<void>) {
  const server = serve({ port: 0, hostname: '127.0.0.1', fetch: app.fetch })
  try {
    await once(server, 'listening')
    const addr = server.address()
    assert.ok(addr && typeof addr === 'object')
    const url = 'http://127.0.0.1:' + addr.port
    const bundled = process.env.TEST_BUNDLED_CLIENTS === '1'
    const run = clientRunner(url, undefined, bundled)
    const child = spawn(process.execPath, [(bundled ? 'dist/' : 'tools/') + 'pinfolio-mcp.mjs'], {
      env: { ...process.env, PINFOLIO_URL: url, PINFOLIO_TOKEN: token }, timeout: 30000,
    })
    const closed = once(child, 'close')
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    let id = 0
    async function rpc(method: string, params = {}) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n')
      const line = await lines.next()
      assert.ok(!line.done)
      const reply = JSON.parse(line.value)
      assert.equal(reply.id, id)
      return reply
    }
    async function call(name: string, args = {}, error?: string) {
      const reply = await rpc('tools/call', { name, arguments: args })
      assert.equal(reply.error, undefined, name)
      assert.equal(reply.result.isError, !!error, name)
      const body = JSON.parse(reply.result.content[0].text)
      if (error) assert.equal(body.code, error)
      return body
    }
    try {
      const init = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: {} })
      assert.equal(init.result.protocolVersion, '2025-11-25')
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
      await check({ cli: (...args) => run(args, token), rpc, call })
    } finally {
      child.stdin.end()
      assert.equal((await closed)[0], 0)
    }
  } finally { await new Promise<void>(done => server.close(() => done())) }
}
