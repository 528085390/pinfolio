import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, statSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serve } from '@hono/node-server'

test('CLI and MCP stdio use one isolated HTTP server, authorization and write receipts', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pinfolio-client-'))
  process.env.PINBOARD_DATA = dir
  process.env.PINBOARD_TEST_MODE = '1'
  process.env.SERVICES_FILE = join(dir, 'services.json')
  const { DATA_DIR } = await import('../../server/shared/infrastructure/paths.js')
  assert.equal(DATA_DIR, dir)
  const { db } = await import('../../server/db.js')
  const { createApp } = await import('../../server/app.js')
  const app = createApp()
  const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' })
  t.after(async () => {
    await new Promise<void>(done => server.close(() => done()))
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await new Promise<void>(resolve => server.once('listening', resolve))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const url = 'http://127.0.0.1:' + addr.port
  const setup = await app.request('/api/auth/setup', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'client-fixture-123' }) })
  async function issue(scopes?: string[]) {
    const res = await app.request('/api/auth/agents', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: setup.headers.get('set-cookie')!.split(';')[0] },
      body: JSON.stringify({ noteIds: '*', scopes, expiresAt: new Date(Date.now() + 600000).toISOString(), name: 'client' }) })
    assert.equal(res.status, 201)
    return (await res.json() as { token: string }).token
  }
  const reader = await issue()
  const writer = await issue(['notes:read', 'notes:write', 'assets:read', 'monitors:read', 'services:read'])
  function run(args: string[], token: string | undefined, input = '', mcp = false, origin = url) {
    return new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [mcp ? 'tools/pinfolio-mcp.mjs' : 'tools/pinfolio.mjs', ...args], {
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
  const create = ['notes', 'create', '--content', 'from cli', '--key', 'once']
  assert.equal((await run(create, reader)).code, 3)
  const created = await run(create, writer)
  assert.equal(created.code, 0)
  assert.equal(created.err, '')
  const { id, version } = JSON.parse(created.out)
  assert.equal((await run([...create, '--bad'], reader)).code, 2)
  assert.equal((await run(['monitors', 'status', '--json'], writer)).code, 0)
  assert.equal((await run(['services', 'list'], writer)).code, 0)
  assert.equal((await run(['assets', 'expiring', '--days', '7'], writer)).code, 0)
  assert.equal((await run(create, writer, '', false, 'http://example.org')).code, 2)
  const search = ['notes', 'search', 'from cli']
  assert.equal(JSON.parse((await run(search, reader)).out).items.length, 1)
  if (process.platform !== 'win32') {
    const saved = await run(['login'], undefined, reader)
    assert.equal(saved.code, 0)
    assert.doesNotMatch(saved.out + saved.err, /pfa_/)
    const file = join(dir, 'pinfolio', 'agent.json')
    assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.equal((await run(search, undefined)).code, 0)
    assert.equal((await run(search, undefined, '', false, 'https://example.org')).code, 2)
    chmodSync(file, 0o644)
    assert.equal((await run(search, undefined)).code, 2)
  }

  const rpc = (method: string, id?: number, params?: unknown) => JSON.stringify({ jsonrpc: '2.0', method, id, params })
  async function session(token: string) {
    const call = (n: number, name: string, args = {}) => rpc('tools/call', n, { name, arguments: args })
    const input = [
      '{', rpc('initialize', 1, { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }),
      rpc('notifications/initialized'), rpc('ping', 2), rpc('tools/list', 3),
      call(4, 'note_create', { content: 'from cli', key: 'once' }),
      call(5, 'note_update', { id, version, content: 'by mcp', key: 'edit' }),
      call(6, 'search', { q: 'by mcp' }), call(7, 'note_delete'), call(8, 'service_list', { secret: true }),
      call(9, 'asset_expiring'), call(10, 'monitor_status'), call(11, 'service_list'),
    ]
    const result = await run([], token, input.join('\n') + '\n', true)
    assert.equal(result.code, 0)
    assert.equal(result.err, '')
    assert.doesNotMatch(result.out, /pfa_/)
    const results = result.out.trim().split('\n').map(line => JSON.parse(line))
    assert.equal(results.length, 12)
    assert.equal(results[0].error.code, -32700)
    assert.equal(results[1].result.protocolVersion, '2025-06-18')
    assert.deepEqual(results[2].result, {})
    assert.equal(results[7].error.code, -32602)
    assert.equal(results[8].error.code, -32602)
    return results
  }
  const denied = await session(reader)
  assert.equal(denied[3].result.tools.length, 1)
  assert.ok(denied[4].result.isError && denied[5].result.isError)
  const granted = await session(writer)
  assert.equal(granted[3].result.tools.length, 6)
  assert.deepEqual(JSON.parse(granted[4].result.content[0].text), JSON.parse(created.out))
  assert.equal(JSON.parse(granted[5].result.content[0].text).version, 2)
  assert.equal(JSON.parse(granted[6].result.content[0].text).items[0].id, id)
  for (const i of [9, 10, 11]) assert.equal(granted[i].result.isError, false)
  const stale = await run(['notes', 'update', String(id), '--content', 'old', '--version', '1', '--key', 'bad'], writer)
  assert.equal(stale.code, 4)
  assert.equal(JSON.parse(stale.err).code, 'http_409')
})
