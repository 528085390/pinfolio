import { localPgOnly } from './pg-availability.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Hono } from 'hono'
import { ImapFlow } from 'imapflow'
import { Search } from '../../server/contexts/search/application/search.js'
import { defaultScopes, searchScopes, type SearchResponse } from '../../shared/search.js'

test('F5 empty queries and invalid input never touch the index', async () => {
  const calls: string[] = []
  const search = new Search({ async find(scope) { calls.push(scope); return [] } })
  assert.equal(await search.query({ q: 'a', scopes: [] }), undefined)
  assert.deepEqual((await search.query({ q: '  ' }))?.groups.map(g => g.items), defaultScopes.map(() => []))
  assert.deepEqual(calls, [])
  await search.query({ q: 'a' })
  assert.deepEqual(calls, [...defaultScopes])
})

const fixture = `
  INSERT INTO projects (name,description,created_at,updated_at) VALUES
    ('跨组 Alpha %_!\\','',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),('Beta','跨组',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
  INSERT INTO tasks (title,description,project_id,created_by_kind,created_by_id,created_at,updated_at) VALUES
    ('跨组 Alpha %_!\\','',1,'owner','owner',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
    ('Beta','跨组 body',NULL,'owner','owner',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
  INSERT INTO inbox_items (title,content,source_type,content_fingerprint,space_key,created_by_kind,captured_at,updated_at) VALUES
    ('跨组 Alpha %_!\\','body','text','a','owner','owner',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
    ('Beta','跨组 body','text','b','owner','owner',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
  INSERT INTO notes (content, archived, created_at, updated_at) VALUES
    ('跨组 Alpha %_!\\ password=private', FALSE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
    ('跨组 Beta', FALSE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
    ('跨组 Archive', TRUE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
  INSERT INTO assets (name, custom, created_at, updated_at) VALUES
    ('跨组 Alpha %_!\\', '{"x":"forbidden"}', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
    ('跨组 Beta', '{}', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
  INSERT INTO monitors (id,name,type,ssh_password,created_at,updated_at)
    VALUES (1,'跨组 Alpha %_!\\','ssh','forbidden',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
  INSERT INTO heartbeats (monitor_id,status,msg,time) VALUES (1,0,'forbidden',CURRENT_TIMESTAMP);
  INSERT INTO incidents (monitor_id,kind,opened_at,last_at) VALUES
    (1,'down',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),(1,'missing',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
  INSERT INTO mail_accounts (id,host,username,password,enabled,created_at,updated_at) VALUES
    (1,'127.0.0.1','user','forbidden',TRUE,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
    (2,'127.0.0.1','user','forbidden',FALSE,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
    (3,'127.0.0.1','user','forbidden',TRUE,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
  INSERT INTO mail_messages (account_id,folder,uid,subject,from_name,from_addr,snippet,to_json,synced_at) VALUES
    (1,'INBOX',1,'跨组 Alpha %_!\\','','','','["forbidden"]',CURRENT_TIMESTAMP),
    (1,'INBOX',2,'sender','跨组 NameOnly','','','[]',CURRENT_TIMESTAMP),
    (1,'归档',1,'address','','跨组 AddrOnly','','[]',CURRENT_TIMESTAMP),
    (3,'INBOX',1,'preview','','','跨组 SnippetOnly','[]',CURRENT_TIMESTAMP),
    (2,'INBOX',1,'跨组 forbidden','','','','[]',CURRENT_TIMESTAMP);
  INSERT INTO mail_bodies (account_id,uid,text,html,fetched_at) VALUES (1,1,'forbidden','forbidden',CURRENT_TIMESTAMP);
  INSERT INTO mail_local_read (account_id,uid,read_at) VALUES (1,2,CURRENT_TIMESTAMP);
  UPDATE notes SET scope='project_only' WHERE id=1;
  INSERT INTO project_links (project_id,kind,resource_id,created_at) VALUES (1,'note','1',CURRENT_TIMESTAMP);
  UPDATE projects SET archived=TRUE WHERE id=2;
  INSERT INTO tasks (title,description,created_by_kind,created_by_id,created_at,updated_at) VALUES
    ('Reference #1','','owner','owner',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
    ('Reference','abc1 and #1 and note:1','owner','owner',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
  INSERT INTO monitors (id,name,type,created_at,updated_at)
    VALUES (2,'Reference #1','http',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
`

function isolated(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pinfolio-search-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function contract(t: TestContext, app: Hono, read: (sql: string) => Promise<unknown>) {
  const connect = t.mock.method(ImapFlow.prototype, 'connect', async () => { throw Error('unexpected IMAP') })
  const state = () => Promise.all(['mail_messages', 'mail_local_read', 'mail_bodies', 'mail_sync_state']
    .map(table => read('SELECT * FROM ' + table + ' ORDER BY account_id,folder')))
  const before = await state()
  const path = '/api/search/query'
  let cookie = ''
  const post = (body: unknown, url = path, type = 'application/json') => app.request(url, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': type, 'Accept-Language': 'en' },
    body: JSON.stringify(body),
  })
  const setup = await post({ password: 'test-only-search-f5' }, '/api/auth/setup')
  function expectError(res: Response, status: number) {
    assert.equal(res.status, status)
    assert.equal(res.headers.get('cache-control'), 'no-store', String(status))
  }
  expectError(await post({ q: '跨组' }), 401)
  expectError(await post({ q: 'note:1' }), 401)
  cookie = setup.headers.get('set-cookie')!.split(';')[0]
  const { token } = await (await post({ name: 'legacy' }, '/api/auth/tokens')).json() as { token: string }
  assert.ok(token)
  expectError(await app.request(path, { method: 'POST', body: JSON.stringify({ q: '跨组' }),
    headers: { Cookie: cookie, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' } }), 403)
  expectError(await app.request(path, { method: 'POST', body: JSON.stringify({ q: '#1' }),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' } }), 403)
  expectError(await post({}, path, 'text/plain'), 415)
  expectError(await post({ q: 'x'.repeat(32 * 1024) }), 413)
  const search = async (body: unknown) => {
    const res = await post(body)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    const data = await res.json() as SearchResponse
    assert.doesNotMatch(JSON.stringify(data), /private|forbidden|SnippetOnly|NameOnly|AddrOnly|Archive/)
    return data.groups
  }
  for (const invalid of [null, {}, [], { q: null }, { q: 'a'.repeat(201) }, { q: '\0' },
    ...[0, 51, null, 1.2, '2', -1].map(limit => ({ q: 'q', limit })),
    ...[[], 'mail', ['all'], ['notes', 'notes'], [null]].map(scopes => ({ q: 'q', scopes })),
    { q: 'a', extra: true }, { q: 'a', cursor: 'bad' }, { q: 'a', cursor: null }]) {
    expectError(await post(invalid), 400)
  }
  const q = '跨组'
  assert.deepEqual((await search({ q })).map(g => g.scope), [...defaultScopes])
  assert.deepEqual((await search({ q: ' ', scopes: ['mail'] }))[0].items, [])
  const all = await search({ q, scopes: searchScopes, limit: 50 })
  assert.deepEqual(all.map(g => g.items.length), [2, 2, 2, 3, 2, 2, 2, 4])
  assert.deepEqual(all[4].items[1], { kind: 'task', id: 1, label: '跨组 Alpha %_!\\', status: 'todo',
    project: { id: 1, name: '跨组 Alpha %_!\\' } })
  assert.deepEqual(all[3].items.map(i => i.kind), ['monitor', 'incident', 'incident'])
  for (const term of ['1', '#1']) {
    const groups = await search({ q: term })
    assert.deepEqual(groups.map(g => g.scope), [...defaultScopes])
    const exact = groups.flatMap(g => g.items.filter(i => i.exactId))
    assert.deepEqual(exact.map(i => i.kind), ['note', 'asset', 'service', 'monitor', 'incident', 'task', 'inbox', 'project'])
    assert.deepEqual(exact[0], { ...all[0].items[1], exactId: true })
    assert.ok(exact[0].kind === 'note' && exact[0].noteScope === 'project_only' && exact[0].projects?.[0].id === 1)
    assert.deepEqual(groups.flatMap(g => g.items.filter(i => !i.exactId)).map(i => i.label),
      ['Reference #1', 'Reference', 'Reference #1'])
    for (const [scope, expected] of [
      ['tasks', ['task:1', 'task:4', 'task:3']],
      ['monitoring', ['monitor:1', 'incident:1', 'monitor:2']],
    ] as const) {
      let cursor
      for (const key of expected) {
        const [page] = await search({ q: term, scopes: [scope], limit: 1, cursor })
        assert.equal(page.items.length, 1)
        const [hit] = page.items
        assert.ok(hit.kind !== 'mail')
        assert.equal(hit.kind + ':' + hit.id, key)
        assert.equal(!!hit.exactId, hit.id === 1)
        cursor = page.nextCursor
      }
      assert.equal(cursor, null)
    }
  }
  for (const item of (await search({ q: '#1' })).flatMap(g => g.items.filter(i => i.exactId))) {
    const typed = await search({ q: item.kind + ':1', scopes: searchScopes })
    assert.deepEqual(typed.flatMap(g => g.items), [item])
  }
  assert.deepEqual((await search({ q: '1', scopes: ['mail'] }))[0].items, [])
  assert.deepEqual((await search({ q: 'note:1', scopes: ['tasks'] }))[0].items, [])
  assert.deepEqual((await search({ q: 'note:3' })).flatMap(g => g.items), [])
  assert.deepEqual((await search({ q: '#3', scopes: ['notes'] }))[0].items, [])
  assert.deepEqual((await search({ q: 'project:2' })).flatMap(g => g.items),
    [{ kind: 'project', id: 2, label: 'Beta', archived: true, exactId: true }])
  assert.deepEqual((await search({ q: 'abc1' })).flatMap(g => g.items),
    [{ kind: 'task', id: 4, label: 'Reference', status: 'todo' }])
  for (const group of all) {
    const scopes = [group.scope]
    const items = []
    let cursor
    for (let i = 0; i < group.items.length; i++) {
      const [page] = await search({ q, scopes, limit: 1, cursor })
      assert.equal(page.items.length, 1, group.scope)
      items.push(...page.items)
      cursor = page.nextCursor
      if (i === 0) {
        assert.ok(cursor)
        assert.equal((await post({ q, cursor })).status, 400)
        assert.equal((await post({ q: 'different', scopes, cursor })).status, 400)
        assert.equal((await post({ q, scopes: [group.scope === 'notes' ? 'assets' : 'notes'], cursor })).status, 400)
      }
    }
    assert.equal(cursor, null)
    assert.deepEqual(items, group.items)
    assert.equal(new Set(items.map(i => JSON.stringify(i))).size, items.length)
  }
  for (const term of ['%', '_', '!', '\\', 'aLpHa %_!\\']) {
    assert.deepEqual((await search({ q: term, scopes: searchScopes })).map(g => g.items.length), [1, 1, 1, 3, 1, 1, 1, 1])
  }
  for (const term of ['nameonly', 'addronly', 'snippetonly']) {
    assert.equal((await search({ q: term, scopes: ['mail'] }))[0].items.length, 1)
  }
  assert.ok((await search({ q: 'forbidden', scopes: searchScopes })).every(g => !g.items.length))
  const legacy = await app.request('/api/search?q=Beta', { headers: { Cookie: cookie } })
  assert.equal(legacy.status, 200)
  const old = await legacy.json() as { notes: { content: string }[]; assets: { name: string }[] }
  assert.deepEqual(Object.keys(old).sort(), ['assets', 'notes'])
  assert.equal(old.notes[0].content, '跨组 Beta')
  assert.equal(old.assets[0].name, '跨组 Beta')
  assert.deepEqual(await state(), before)
  assert.equal(connect.mock.callCount(), 0)
}

test('F5 SQLite HTTP contract with isolated ledger', async t => {
  const dir = isolated(t)
  process.env.PINBOARD_DATA = dir
  process.env.PINBOARD_TEST_MODE = '1'
  process.env.SERVICES_FILE = join(dir, 'services.json')
  writeFileSync(process.env.SERVICES_FILE, JSON.stringify({ services: [
    { id: '1', name: 'Numeric' },
    { id: 'svc-a', name: '跨组 Alpha %_!\\' }, { id: 'svc-b', name: 'Beta', summary: '跨组' },
  ] }))
  const { DATA_DIR } = await import('../../server/shared/infrastructure/paths.js')
  assert.equal(DATA_DIR, dir)
  const { db } = await import('../../server/db.js')
  try {
    const { createApp } = await import('../../server/app.js')
    db.exec(fixture)
    await contract(t, createApp(), async sql => db.prepare(sql).all())
  } finally { db.close() }
})

test('F5 PostgreSQL 17 HTTP contract', localPgOnly, async t => {
  const dataDir = isolated(t)
  const { migratePg } = await import('../../server/db/pg/index.js')
  const { createPgAppContainer } = await import('../../server/bootstrap/pg-container.js')
  const { createPgHonoApp } = await import('../../server/bootstrap/pg-app.js')
  const { withTempPgCluster, withTestPgSchema } = await import('../helpers/pg-test-harness.mts')
  await withTempPgCluster(config => withTestPgSchema(config, async pool => {
    const version = (await pool.query('SHOW server_version')).rows[0].server_version
    t.diagnostic('PostgreSQL ' + version)
    assert.match(String(version), /^17\./)
    await migratePg(pool)
    const container = await createPgAppContainer({ pool, dataDir, testMode: true, ownsPool: false })
    try {
      await pool.query(fixture + `INSERT INTO services(id,name,summary) VALUES
        ('1','Numeric',''),('svc-a','跨组 Alpha %_!\\',''),('svc-b','Beta','跨组');`)
      await contract(t, createPgHonoApp(container), async sql => (await pool.query(sql)).rows)
    } finally { await container.close() }
  }))
})
