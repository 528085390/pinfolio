import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { writeFileSync, readFileSync, mkdtempSync, rmSync, statSync, chmodSync } from 'node:fs'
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
  // 服务端已提交，但客户端第一次拿不到可解析的响应。
  const lost = new Set(['file-1', 'with-file', 'lost-inbox'])
  const server = serve({ fetch: async req => {
    const res = await app.fetch(req)
    if (res.status === 201 && lost.delete(req.headers.get('idempotency-key') ?? '')) {
      return new Response(req.url.includes('/attachments') ? '{}' : '{', { status: 201 })
    }
    return res
  }, port: 0, hostname: '127.0.0.1' })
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

  const inputFile = join(dir, 'input.md')
  const outputFile = join(dir, 'output.md')
  const data = Buffer.from('# Synthetic attachment')
  writeFileSync(inputFile, data)
  const upload = ['attachments', 'upload', inputFile, '--key', 'file-1']
  const uncertain = await run(upload, writer)
  assert.equal(uncertain.code, 5)
  assert.equal(JSON.parse(uncertain.err).code, 'unconfirmed')
  const staged = JSON.parse((await run(upload, writer)).out)
  assert.deepEqual(JSON.parse((await run(upload, writer)).out), staged)
  assert.equal((await run(['operations', 'status', '--key', 'unknown'], writer)).code, 5)
  const op = await run(['operations', 'status', '--key', 'file-1'], writer)
  assert.equal(JSON.parse(op.out).id, staged.id)
  const deliver = ['notes', 'create', '--key', 'with-file', '--content', '[file](' + staged.url + ')']
  assert.equal(JSON.parse((await run(deliver, writer)).err).code, 'unconfirmed')
  const receipt = await run(['operations', 'status', '--key', 'with-file'], writer)
  const withFile = JSON.parse((await run(deliver, writer)).out)
  assert.equal(JSON.parse(receipt.out).id, withFile.id)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM note_attachments').get()?.n, 1)
  const detail = await run(['notes', 'get', String(withFile.id)], reader)
  assert.equal(JSON.parse(detail.out).attachments[0].id, staged.id)
  const download = await run(['attachments', 'download', String(staged.id), '--note', String(withFile.id),
    '--out', outputFile], reader)
  assert.equal(download.code, 0)
  assert.deepEqual(readFileSync(outputFile), data)

  const rpc = (method: string, id?: number, params?: unknown) => JSON.stringify({ jsonrpc: '2.0', method, id, params })
  async function session(token: string) {
    const call = (n: number, name: string, args = {}) => rpc('tools/call', n, { name, arguments: args })
    const input = [
      '{', rpc('initialize', 1, { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }),
      rpc('notifications/initialized'), rpc('ping', 2), rpc('tools/list', 3),
      call(4, 'note_create', { content: 'from cli', key: 'once' }),
      call(5, 'note_update', { id, version, content: 'by mcp', key: 'edit' }),
      call(6, 'note_search', { q: 'by mcp' }), call(7, 'note_delete'), call(8, 'service_list', { secret: true }),
      call(9, 'asset_expiring'), call(10, 'monitor_status'), call(11, 'service_list'),
      call(12, 'note_get', { id: withFile.id }),
      call(13, 'attachment_download', { id: staged.id, noteId: withFile.id }),
      call(14, 'attachment_upload', { key: 'file-1', name: 'input.md', base64: data.toString('base64') }),
      call(15, 'operation_status', { key: 'file-1' }),
    ]
    const result = await run([], token, input.join('\n') + '\n', true)
    assert.equal(result.code, 0)
    assert.equal(result.err, '')
    assert.doesNotMatch(result.out, /pfa_/)
    const results = result.out.trim().split('\n').map(line => JSON.parse(line))
    assert.equal(results.length, 16)
    assert.equal(results[0].error.code, -32700)
    assert.equal(results[1].result.protocolVersion, '2025-06-18')
    assert.deepEqual(results[2].result, {})
    assert.equal(results[7].error.code, -32602)
    assert.equal(results[8].error.code, -32602)
    return results
  }
  const denied = await session(reader)
  assert.equal(denied[3].result.tools.length, 3)
  assert.ok(denied[4].result.isError && denied[5].result.isError)
  const granted = await session(writer)
  assert.equal(granted[3].result.tools.length, 10)
  assert.deepEqual(JSON.parse(granted[4].result.content[0].text), JSON.parse(created.out))
  assert.equal(JSON.parse(granted[5].result.content[0].text).version, 2)
  assert.equal(JSON.parse(granted[6].result.content[0].text).items[0].id, id)
  for (const i of [9, 10, 11]) assert.equal(granted[i].result.isError, false)
  assert.equal(denied[14].result.isError, true)
  const payload = (i: number) => JSON.parse(granted[i].result.content[0].text)
  assert.equal(payload(12).id, withFile.id)
  assert.equal(payload(13).base64, data.toString('base64'))
  assert.equal(payload(14).id, staged.id)
  assert.equal(payload(15).state, 'committed')
  const inbox = await issue(['inbox:read', 'inbox:write'])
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
  db.exec("UPDATE agent_tokens SET scopes='inbox:read' WHERE scopes LIKE '%inbox:write%'")
  const restricted = await inboxSession()
  assert.deepEqual(restricted[1].tools.map((tool: any) => tool.name), ['inbox_list', 'inbox_get'])
  assert.ok(restricted[2].isError && restricted[5].isError)
  const stale = await run(['notes', 'update', String(id), '--content', 'old', '--version', '1', '--key', 'bad'], writer)
  assert.equal(stale.code, 4)
  assert.equal(JSON.parse(stale.err).code, 'http_409')
})
