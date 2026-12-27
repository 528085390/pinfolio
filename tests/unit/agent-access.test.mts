import { createHash } from 'node:crypto'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { localPgOnly } from './pg-availability.mts'
import { shanghaiDay } from '../../shared/expiry.js'
import { authorize, grant } from '../../server/contexts/identity/domain/agent.js'
import { hashToken, receiptHash } from '../../server/contexts/identity/domain/tokens.js'
import { AgentAccess } from '../../server/contexts/identity/application/agent-access.js'
import type { AgentStore } from '../../server/contexts/identity/domain/agent.js'

test('grant defaults to notes read, fails closed for unknown scopes and expiry', () => {
  const input = { name: 'agent', expiresAt: new Date(Date.now() + 60000).toISOString() }
  assert.deepEqual(grant(input).scopes, ['notes:read'])
  for (const scopes of [[], ['*'], ['notes:delete'], ['backup:read']]) assert.throws(() => grant({ ...input, scopes }))
  assert.throws(() => grant({ ...input, expiresAt: '2001-01-01' }))
  assert.throws(() => authorize({ ...grant(input), id: 1, expiresAt: Date.now(), revokedAt: null }))
})

test('Expired credentials, receipt isolation and auxiliary audit failures', async t => {
  const now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const input = { name: 'test', expiresAt: new Date(now + 1).toISOString() }
  const g = grant(input)
  assert.equal(g.expiresAt - g.createdAt, 1)
  assert.throws(() => grant({ ...input, expiresAt: new Date(now).toISOString() }))
  const token = 'pfa_' + 'b'.repeat(43)
  assert.notEqual(receiptHash(token, 'key', 'abc'), receiptHash(token, 'input', 'abc'))
  assert.notEqual(receiptHash(token, 'key', 'abc'), receiptHash(token + '2', 'key', 'abc'))
  const warn = t.mock.method(console, 'warn', () => {})
  const store = {
    identify: async () => ({ ...g, id: 1, revokedAt: null }),
    audit: async () => { throw new Error('private-marker') },
  } as unknown as AgentStore
  const app = new AgentAccess(store)
  await assert.rejects(app.invoke(token, 'request', 'note_create', async () => ({})), { status: 403 })
  assert.deepEqual(await app.invoke(token, 'request', 'capabilities', async () => ({})), { scopes: g.scopes, noteIds: [] })
  assert.equal(warn.mock.callCount(), 2)
  assert.doesNotMatch(JSON.stringify(warn.mock.calls.map(c => c.arguments)), /private-marker|pfa_/)
})

test('Agent logs discard incoming request ID, path, query and body', async () => {
  const { createLogger } = await import('../../server/shared/infrastructure/logger.js')
  const { createHttpLoggerMiddleware } = await import('../../server/shared/interfaces/http-logger.js')
  const lines: string[] = []
  const logger = createLogger({ write: line => lines.push(line) })
  const app = new Hono()
  app.use('*', createHttpLoggerMiddleware({ logger }))
  const token = 'pfa_' + 'a'.repeat(43)
  await app.request('/api/agent/private-path?q=private-query', { method: 'POST', body: 'private-body',
    headers: { authorization: 'Bearer ' + token, 'X-Request-Id': 'private-id' } })
  logger.info('test', { message: token })
  assert.ok(lines.length >= 2)
  assert.doesNotMatch(lines.join(''), /private-|pfa_/)
})

const fixture = `
  INSERT INTO notes(content,created_at,updated_at) VALUES
    ('seed password=private',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
    ('seed /api/attachments/5',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
  INSERT INTO assets(name,expires_at,custom,created_at,updated_at)
    VALUES ('test password=hiddenvalue','${shanghaiDay()}','{"secret":"private"}',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
  INSERT INTO monitors(id,name,type,ssh_password,created_at,updated_at)
    VALUES (1,'test password=hiddenvalue','ssh','private',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
  INSERT INTO heartbeats(monitor_id,status,msg,time) VALUES (1,0,'private',CURRENT_TIMESTAMP);
`

async function contract(app: Hono, sql: (query: string) => Promise<readonly Record<string, unknown>[]>) {
  let cookie = ''
  function request(path: string, token = '', payload?: unknown, key = '', method = payload ? 'POST' : 'GET') {
    return app.request('/api/' + path, { method, headers: {
      Cookie: cookie, 'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token, 'X-Request-Id': token } : {}),
      ...(key ? { 'Idempotency-Key': key } : {}),
    }, body: payload ? JSON.stringify(payload) : undefined })
  }
  async function send(status: number, ...args: Parameters<typeof request>) {
    const res = await request(...args)
    assert.equal(res.status, status, args[0])
    assert.equal(res.headers.get('cache-control'), 'no-store')
    const data = await res.json() as any
    if (status >= 400) {
      assert.ok(data.code && data.message && data.error === data.message)
      assert.equal(data.requestId, res.headers.get('x-request-id'))
      assert.notEqual(data.requestId, args[1])
    }
    return data
  }
  const auth = 'auth/agents'
  const search = 'agent/search'
  const notes = 'agent/notes'
  const expiresAt = new Date(Date.now() + 3600000).toISOString()
  const cfg = { noteIds: [1, 2], name: 'bot', description: 'test', expiresAt }
  await send(401, auth)
  const setup = await request('auth/setup', '', { password: 'agent-only-test-pass' })
  cookie = setup.headers.get('set-cookie')!.split(';')[0]
  await send(401, search, '', {})
  const legacyToken = (await (await request('auth/tokens', '', { name: 'legacy' })).json() as { token: string }).token
  assert.match(legacyToken, /^pb_/)
  assert.equal((await request('notes', legacyToken)).status, 200)
  await send(401, search, legacyToken, {})
  await send(403, auth, legacyToken)
  await send(400, auth, '', { ...cfg, scopes: ['*'] })
  await send(400, auth, '', { ...cfg, noteIds: [999999] })
  const empty = await send(201, auth, '', { ...cfg, noteIds: undefined })
  assert.deepEqual((await send(200, notes, empty.token)).items, [])
  const reader = await send(201, auth, '', cfg)
  assert.match(reader.token, /^pfa_[\w-]{43}$/)
  const stored = (await sql('SELECT * FROM agent_tokens ORDER BY id DESC'))[0]
  assert.equal(stored.token_hash, hashToken(reader.token))
  assert.equal(stored.last_used_at, null)
  const r = reader.token
  await send(401, search, r + 'x', {})
  const list = (await send(200, auth)).items
  assert.doesNotMatch(JSON.stringify(list), /token|hash|pfa_/i)
  assert.deepEqual(list[0].scopes, ['notes:read'])
  await send(403, notes, r, { content: 'forbidden' }, 'new')
  for (const url of [auth, auth + '/audit', 'backup/download', 'assets', 'mail', 'hosts', 'monitors',
    'system/status', 'agent/assets/expiring', 'agent/monitors/status', 'agent/services']) await send(403, url, r)
  await send(400, auth, '', { ...cfg, scopes: ['notes:write'] })
  const writer = await send(201, auth, '', { ...cfg, scopes: ['notes:read', 'notes:write'] })
  const w = writer.token
  await send(200, search, w, {})
  await send(403, 'notes/1', w, undefined, '', 'DELETE')
  await send(403, notes + '/1', w, undefined, '', 'DELETE')
  await send(403, 'monitors/1', w, {}, '', 'PATCH')
  await send(400, notes, w, { content: 'test' })
  await send(403, notes, w, { content: '/api/attachments/2' }, 'att')
  await send(413, notes, w, { content: 'x'.repeat(140000) }, 'big')
  await send(400, search, r, { limit: 51 })
  assert.equal((await send(200, search, r, { q: 'private' })).items.length, 0)
  await send(400, notes, w, { content: w }, 'unsafe')
  const a = await send(200, search, r, { q: 'seed', limit: 1 })
  const b = await send(200, search, r, { q: 'seed', limit: 1, cursor: a.nextCursor })
  assert.equal(b.nextCursor, null)
  assert.notEqual(a.items[0].id, b.items[0].id)
  assert.doesNotMatch(JSON.stringify(b), /private/)
  for (const item of [...a.items, ...b.items]) {
    await send(403, notes + '/' + item.id, w, { content: 'test', version: item.version }, 'secret', 'PATCH')
  }
  const content = 'source-unique #agent'
  const create = () => send(201, notes, w, { content }, 'retry-key')
  const [created, duplicate] = await Promise.all([create(), create()])
  assert.deepEqual(duplicate, created)
  assert.equal(created.version, 1)
  assert.equal((await send(200, search, w, { q: content })).items.length, 1)
  await send(409, notes, w, { content: 'another' }, 'retry-key')
  const path = notes + '/' + created.id
  const patch = { content: 'second', version: 1 }
  const update = () => send(200, path, w, patch, 'edit', 'PATCH')
  const updated = await update()
  assert.equal(updated.version, 2)
  assert.deepEqual(await update(), updated)
  await send(409, path, w, patch, 'stale', 'PATCH')
  const legacy = 'notes/' + created.id
  assert.equal((await request(legacy, '', patch, '', 'PATCH')).status, 409)
  assert.equal((await request(legacy, '', { content: 'human' }, '', 'PATCH')).status, 200)
  await send(409, path, w, { ...patch, version: 2 }, 'race', 'PATCH')
  assert.deepEqual(await create(), created)
  // 网页上传契约，随后完全使用受限身份。独立 pb_ 客户端核对最终结果。
  const digest = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')
  const zip = Buffer.from('UEsDBBQAAAAAAKKRm127pfIbCwAAAAsAAAAHAAAAdGFzay5tZGFnZW50IGlucHV0UEsBAhQAFAAAAAAAopGbXbul8hsLAAAACwAAAAcAAAAAAAAAAAAAAIABAAAAAHRhc2subWRQSwUGAAAAAAEAAQA1AAAAMAAAAAAA', 'base64')
  const upload = (name: string, data: Buffer, token?: string, key = '') =>
    app.request('/api/' + (token ? 'agent/' : '') + 'attachments?name=' + name, {
      method: 'POST', body: new Uint8Array(data), headers: { 'x-pinfolio-upload': '1',
        ...(token ? { authorization: 'Bearer ' + token, 'idempotency-key': key } : { cookie }) },
    })
  async function webNote(name: string) {
    const file = await (await upload(name, zip)).json() as any
    return await (await request('notes', '', { content: 'assignment [' + name + '](' + file.url + ')' })).json() as any
  }
  const source = await webNote('task.zip')
  const other = await webNote('other.zip')
  const sourceFile = source.attachments[0].id
  const otherFile = other.attachments[0].id
  const grant = { ...cfg, noteIds: [source.id], scopes: ['notes:read', 'notes:write'] }
  const scoped = await send(201, auth, '', grant)
  const client = scoped.token
  const ro = (await send(201, auth, '', { ...grant, scopes: ['notes:read'] })).token
  const found = await send(200, notes + '?q=assignment', client)
  assert.deepEqual(found.items.map((item: any) => item.id), [source.id])
  assert.equal((await send(200, notes + '/' + source.id, ro)).attachments[0].sha256, digest(zip))
  const filePath = (file: number, note: number) => 'agent/attachments/' + file + '?noteId=' + note
  const download = await request(filePath(sourceFile, source.id), client)
  assert.equal(download.status, 200)
  assert.equal(download.headers.get('cache-control'), 'no-store')
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), zip)
  const partial = await app.request('/api/' + filePath(sourceFile, source.id), {
    headers: { authorization: 'Bearer ' + ro, range: 'bytes=0-5' },
  })
  assert.equal(partial.status, 206)
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()), zip.subarray(0, 6))
  for (const token of [ro, client]) {
    await send(404, notes + '/' + other.id, token)
    await send(404, filePath(otherFile, other.id), token)
    await send(404, filePath(otherFile, source.id), token)
    await send(403, 'attachments/' + otherFile, token)
    await send(403, 'export', token)
  }
  assert.equal((await upload('bad.zip', zip, ro, 'bad')).status, 403)
  await send(404, notes + '/' + other.id, client, { content: 'blind', version: 1 }, 'blind', 'PATCH')
  await send(403, notes, client, { content: '/api/attachments/' + otherFile }, 'steal')
  const query = (key: string) => send(200, 'agent/operation', client, undefined, key)
  assert.deepEqual(await query('unknown'), { state: 'unconfirmed' })
  const output = [
    { name: 'report.pdf', data: Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n') },
    { name: 'summary.md', data: Buffer.from('# Report\nVerified.') },
  ]
  const files = []
  for (const { name, data } of output) {
    // 丢弃首次响应，从独立查询和原请求重试获得 ID。
    await upload(name, data, client, name)
    const result = await query(name)
    assert.equal(result.state, 'committed')
    assert.equal(result.sha256, digest(data))
    const retry = await upload(name, data, client, name)
    assert.equal(retry.status, 201)
    const file = await retry.json() as any
    assert.equal(file.id, result.id)
    assert.equal((await upload(name, zip, client, name)).status, 409)
    await send(404, filePath(file.id, source.id), client)
    await send(403, notes, w, { content: file.url }, 'steal-' + name)
    files.push(file)
  }
  assert.equal((await sql('SELECT id FROM attachments')).length, 4)
  const delivery = { content: 'delivery ' + files.map(file => '[' + file.name + '](' + file.url + ')').join(' ') }
  await request(notes, client, delivery, 'deliver')
  const saved = await send(201, notes, client, delivery, 'deliver')
  assert.equal(saved.id, (await query('deliver')).id)
  assert.equal((await send(200, search, client, { q: 'delivery' })).items.length, 1)
  assert.equal((await send(200, notes + '/' + saved.id, client)).attachments.length, 2)
  const external = async (path: string) => app.request('/api/' + path, { headers: { authorization: 'Bearer ' + legacyToken } })
  const verified = await (await external('notes/' + saved.id)).json() as any
  assert.equal(verified.content, delivery.content)
  assert.equal(verified.attachments.length, 2)
  for (const { data, name } of output) {
    const { id } = verified.attachments.find((file: any) => file.name === name)
    const read = await external('attachments/' + id)
    assert.equal(digest(new Uint8Array(await read.arrayBuffer())), digest(data))
  }
  await send(403, notes + '/' + saved.id, client, { content: 'drop', version: 1 }, 'drop', 'PATCH')
  await send(200, notes + '/' + saved.id, client, { content: delivery.content + ' updated', version: 1 }, 'keep', 'PATCH')
  await send(403, notes, client, { content: delivery.content }, 'rebind')
  assert.equal((await request('notes/' + source.id, '', { archived: true }, '', 'PATCH')).status, 200)
  await send(404, filePath(sourceFile, source.id), client)
  await send(404, notes + '/' + source.id, ro)
  await send(200, auth + '/' + scoped.id + '/revoke', '', {})
  await send(401, filePath(files[0].id, saved.id), client)
  const full = await send(201, auth, '', { ...cfg, scopes: ['assets:read','monitors:read','services:read'] })
  for (const url of ['agent/assets/expiring', 'agent/monitors/status', 'agent/services']) {
    assert.equal((await send(200, url + '?q=hiddenvalue', full.token)).items.length, 0)
    const result = await send(200, url + '?q=test', full.token)
    assert.equal(result.items.length, 1)
    assert.doesNotMatch(JSON.stringify(result), /private|ssh_password|custom|summary|msg/)
  }
  assert.ok((await send(200, auth + '?agentId=' + reader.id)).items[0].lastUsedAt)
  await send(200, auth + '/' + writer.id + '/revoke', '', {})
  await send(401, notes, w, { content }, 'retry-key')
  await sql('UPDATE agent_tokens SET created_at=1,expires_at=2 WHERE id=' + reader.id)
  await send(401, search, r, {})
  const audit = (await send(200, auth + '/audit?limit=50&agentId=' + writer.id)).items
  assert.ok(audit.every((e: any) => e.agentId === writer.id && e.occurredAt))
  for (const status of [201, 200, 400, 403, 409, 401]) assert.ok(audit.some((e: any) => e.status === status))
  assert.ok(audit.some((e: any) => e.action === 'note_update' && e.resourceId === created.id && e.version === 2))
  assert.doesNotMatch(JSON.stringify(await sql('SELECT * FROM agent_audit')), /pfa_|source-unique|retry-key|private/)
  return { revoked: w, content, created }
}

function isolated(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pinfolio-agent-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('SQLite agent access and legacy note contract', async t => {
  const dir = isolated(t)
  process.env.PINBOARD_DATA = dir
  process.env.PINBOARD_TEST_MODE = '1'
  process.env.SERVICES_FILE = join(dir, 'services.json')
  writeFileSync(process.env.SERVICES_FILE, JSON.stringify({ services: [{ id: 'svc', name: 'test password=hiddenvalue', summary: 'private' }] }))
  const { DATA_DIR } = await import('../../server/shared/infrastructure/paths.js')
  assert.equal(DATA_DIR, dir)
  const { db } = await import('../../server/db.js')
  try {
    const { createApp } = await import('../../server/app.js')
    db.exec(fixture)
    await contract(createApp(), async query => db.prepare(query).all())
  } finally { db.close() }
})

test('PG17 agent access and legacy note contract', localPgOnly, async t => {
  const dataDir = isolated(t)
  const { migratePg } = await import('../../server/db/pg/index.js')
  const { createPgAppContainer } = await import('../../server/bootstrap/pg-container.js')
  const { createPgHonoApp } = await import('../../server/bootstrap/pg-app.js')
  const { withTempPgCluster, withTestPgSchema } = await import('../helpers/pg-test-harness.mts')
  await withTempPgCluster(config => withTestPgSchema(config, async pool => {
    assert.match(String((await pool.query('SHOW server_version')).rows[0].server_version), /^17\./)
    assert.ok((await migratePg(pool)).applied.includes('0005_agent_access'))
    const container = await createPgAppContainer({ pool, dataDir, testMode: true, ownsPool: false })
    try {
      await pool.query(fixture + "INSERT INTO services(id,name,summary) VALUES ('svc','test password=hiddenvalue','private')")
      const { revoked, content, created } = await contract(createPgHonoApp(container),
        async query => (await pool.query(query)).rows)
      const { collectPgBackup } = await import('../../server/contexts/backup/infrastructure/pg-backup-collect.js')
      const { restorePgBackup } = await import('../../server/contexts/backup/infrastructure/pg-backup-restore.js')
      const archive = await collectPgBackup({ pool, dataDir, outputDir: dataDir, date: new Date(), instanceId: 'test' })
      await withTestPgSchema(config, async dest => {
        const result = await restorePgBackup({ pool: dest, file: archive.file })
        assert.ok(result.ok)
        assert.ok(result.sequencesCalibrated.includes('agent_tokens'))
        assert.ok(result.sequencesCalibrated.includes('agent_audit'))
        for (const table of ['agent_tokens', 'agent_audit', 'notes']) {
          const query = 'SELECT * FROM ' + table + ' ORDER BY id'
          assert.deepEqual((await dest.query(query)).rows, (await pool.query(query)).rows)
        }
        const copy = await createPgAppContainer({ pool: dest, dataDir, testMode: true, ownsPool: false })
        try {
          const restored = createPgHonoApp(copy)
          const res = await restored.request('/api/agent/notes', { method: 'POST',
            headers: { Authorization: 'Bearer ' + revoked, 'Content-Type': 'application/json', 'Idempotency-Key': 'retry-key' },
            body: JSON.stringify({ content }) })
          assert.equal(res.status, 401)
          const row = (await dest.query('SELECT resource_id,note_version FROM agent_audit WHERE key_hash=$1',
            [receiptHash(revoked, 'key', 'retry-key')])).rows[0]
          assert.equal(Number(row.resource_id), created.id)
          assert.equal(row.note_version, created.version)
        } finally { await copy.close() }
      })
    } finally { await container.close() }
  }))
})
