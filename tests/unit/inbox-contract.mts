import assert from 'node:assert/strict'
import { checkInboxClients } from './inbox-clients.mts'
import type { Hono } from 'hono'

export async function contract(app: Hono, sql: (query: string) => Promise<readonly Record<string, unknown>[]>, pg = false) {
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
    assert.equal(res.status, status, args[0] + ' ' + await res.clone().text())
    if (!args[0].startsWith('notes/')) assert.equal(res.headers.get('cache-control'), 'no-store')
    const data = await res.json() as any
    if (status >= 400) {
      assert.ok(data.code && data.message && data.error === data.message)
      assert.equal(data.requestId, res.headers.get('x-request-id'))
      assert.notEqual(data.requestId, args[1])
    }
    return data
  }

  await send(401, 'inbox')
  const setup = await request('auth/setup', '', { password: 'inbox-test-pass-123' })
  cookie = setup.headers.get('set-cookie')!.split(';')[0]
  const cross = await app.request('/api/inbox', { headers: { Cookie: cookie, Origin: 'https://other.example.org' } })
  assert.equal(cross.status, 403)
  const input = { sourceUrl: 'HTTPS://EXAMPLE.org:443/a/../B?y=%2F&x=1#A', content: 'original /api/attachments/1', tags: ['seed'] }
  const first = await send(201, 'inbox', '', input, 'first')
  assert.equal(first.deduplicated, false)
  const path = 'inbox/' + first.id
  const detail = () => send(200, path)
  const patch = (version: number, fields: object, status = 200) => send(status, path, '', { version, ...fields }, '', 'PATCH')
  assert.equal((await detail()).sourceUrl, input.sourceUrl)
  await patch(1, { title: 'Curated', tags: ['mine'], priority: 'high', status: 'dismissed' })
  assert.deepEqual(await send(201, 'inbox', '', input, 'first'), first)
  await send(409, 'inbox', '', { ...input, content: 'different' }, 'first')
  const same = await send(201, 'inbox', '', { ...input, sourceUrl: 'https://example.org/a/../B?y=%2F&x=1#A' }, 'second')
  assert.equal(same.id, first.id)
  assert.equal(same.deduplicated, true)
  const item = await detail()
  assert.equal(item.status, 'dismissed')
  assert.equal(item.priority, 'high')
  assert.equal(item.title, 'Curated')
  assert.deepEqual(item.tags, ['mine'])
  assert.equal((await send(200, 'inbox')).items.length, 0)
  await patch(1, { status: 'pending' }, 409)
  await patch(2, { status: 'pending' })
  await send(409, path + '/convert', '', { version: 1 })
  await sql(pg ? "ALTER TABLE agent_audit ADD CONSTRAINT fail_convert CHECK(action <> 'inbox_convert')" :
    "CREATE TRIGGER fail_convert BEFORE INSERT ON agent_audit WHEN NEW.action='inbox_convert' BEGIN SELECT RAISE(ABORT,'fixture'); END")
  await send(500, path + '/convert', '', { version: 3 }, 'lost')
  assert.equal((await detail()).status, 'pending')
  assert.equal((await detail()).content, input.content)
  assert.equal((await sql('SELECT * FROM notes')).length, 0)
  await sql(pg ? 'ALTER TABLE agent_audit DROP CONSTRAINT fail_convert' : 'DROP TRIGGER fail_convert')
  const convert = { version: 3 }
  await request(path + '/convert', '', convert, 'lost')
  const saved = await send(200, path + '/convert', '', convert, 'lost')
  assert.equal((await detail()).targetId, saved.noteId)
  await send(409, path + '/convert', '', convert, 'again')
  await send(409, path + '/convert', '', { ...convert, content: 'new' }, 'lost')
  const note = await send(200, 'notes/' + saved.noteId)
  assert.ok(note.content.includes(input.sourceUrl))
  assert.match(note.content, /Curated[\s\S]*original[\s\S]*#mine/)
  assert.deepEqual(note.tags.map((t: any) => t.name), ['mine'])
  const count = async (table: string) => Number((await sql('SELECT COUNT(*) AS n FROM ' + table))[0].n)
  assert.equal(await count('notes'), 1)
  assert.equal(await count('inbox_items'), 1)
  const copy = await send(201, 'inbox', '', { ...input, allowDuplicate: true, originItemId: first.id }, 'another')
  assert.notEqual(copy.id, first.id)
  assert.equal((await send(200, 'inbox/' + copy.id)).originItemId, first.id)
  const race = (key: string) => request('inbox/' + copy.id + '/convert', '', { version: 1, content: 'reviewed' }, key)
  assert.deepEqual((await Promise.all([race('left'), race('right')])).map(res => res.status).sort(), [200, 409])
  assert.equal(await count('notes'), 2)
  const text = await Promise.all([' a\r\nb\r ', 'a\nb'].map((content, i) => send(201, 'inbox', '', { content }, 'text' + i)))
  assert.equal(text[0].id, text[1].id)
  assert.equal(text.filter(r => r.deduplicated).length, 1)
  assert.equal((await send(200, 'inbox?status=all&space=owner&tag=mine&q=Curated&sourceType=link')).items.length, 1)
  const page = await send(200, 'inbox?status=all&limit=1')
  assert.ok(page.nextCursor)
  const more = await send(200, 'inbox?status=all&cursor=' + encodeURIComponent(page.nextCursor))
  assert.equal(more.items.length, 2)
  await send(400, 'inbox?limit=51')
  await send(400, 'inbox', '', { sourceUrl: 'javascript:alert(0)' })

  const auth = 'auth/agents'
  const grant = (name: string, scopes?: string[], status = 201) => send(status, auth, '',
    { name, scopes, expiresAt: new Date(Date.now() + 360000).toISOString() })
  const legacy = await grant('legacy')
  const machine = 'agent/inbox'
  await send(403, machine, legacy.token)
  await grant('invalid', ['inbox:write'], 400)
  const reader = await grant('reader', ['inbox:read'])
  await send(403, machine, reader.token, input, 'denied')
  const scopes = ['inbox:read', 'inbox:write']
  const a = await grant('A', scopes)
  const b = await grant('B', scopes)
  const key = 'private-once'
  const captured = await send(201, machine, a.token, input, key)
  assert.equal(captured.deduplicated, false)
  assert.deepEqual(await send(201, machine, a.token, input, key), captured)
  assert.equal((await send(201, machine, a.token, input, 'other')).deduplicated, true)
  await send(409, machine, a.token, { content: 'x' }, key)
  await send(400, machine, a.token, { ...input, allowDuplicate: true }, 'dup')
  await send(400, machine, a.token, { content: a.token }, 'credential')
  await send(400, machine, a.token, input)
  const op = 'agent/operation'
  assert.deepEqual(await send(200, op, a.token, undefined, key), { state: 'committed', action: 'inbox_capture', ...captured })
  assert.deepEqual(await send(200, op, b.token, undefined, key), { state: 'unconfirmed' })
  await send(403, 'agent/notes/' + saved.noteId, a.token)
  await send(404, machine + '/' + captured.id, b.token)
  await send(403, machine + '/' + captured.id + '/convert', a.token, { version: 1 })
  await send(403, 'inbox', a.token)
  assert.deepEqual((await send(200, machine + '?q=original', b.token)).items, [])
  const other = await send(201, machine, b.token, input, key)
  assert.notEqual(other.id, captured.id)
  assert.equal(other.deduplicated, false)
  const review = 'inbox/' + captured.id
  assert.equal((await send(200, review)).createdByName, 'A')
  await send(200, review + '/convert', '', { version: 1 })
  const own = await send(200, machine + '/' + captured.id, a.token)
  assert.equal(own.status, 'converted')
  assert.ok(!('targetId' in own))
  const mixed = await grant('mixed', [...scopes, 'notes:read', 'notes:write'])
  await send(201, 'agent/notes', mixed.token, { content: 'note' }, 'shared-key')
  await send(409, machine, mixed.token, input, 'shared-key')
  await sql("UPDATE agent_tokens SET scopes='inbox:read,inbox:write' WHERE id=" + mixed.id)
  await send(403, op, mixed.token, undefined, 'shared-key')
  assert.doesNotMatch(JSON.stringify(await sql('SELECT * FROM agent_audit')), /pfa_|private-once|original|Curated/)
  const client = await grant('client', scopes)
  await checkInboxClients(app, client.token, reader.token, () =>
    sql("UPDATE agent_tokens SET scopes='inbox:read' WHERE id=" + client.id))
  return { legacy, a, captured, key }
}
