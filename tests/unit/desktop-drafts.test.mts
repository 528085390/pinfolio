import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openDrafts } from '../../desktop/drafts.js'

const note = { content: 'private memo', pinned: true, incident: '' }
const review = { ...note, incident: '17', content: 'ＡＢＣ' }
const service = 'https://example.org/app/'
const auth = () => Response.json({ authed: true, demo: null })
const cipher = {
  isEncryptionAvailable: () => true,
  encryptString: (s: string) => Buffer.from(s).reverse(),
  decryptString: (b: Buffer) => b.reverse().toString(),
}
function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pinfolio-drafts-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('断网落盘，重启按站点隔离；并发同步只提交一次，保留置顶和部署前缀', async t => {
  const dir = temp(t)
  const offline = openDrafts(dir, service, cipher, async () => { throw Error() })
  offline.save(note)
  await offline.sync()
  assert.equal(offline.status().connection, 'offline')
  assert.equal(openDrafts(dir, service + 'other', cipher, fetch).status().count, 0)
  assert.ok(!readFileSync(join(dir, readdirSync(dir)[0])).includes(note.content))
  const calls: string[] = []
  const queue = openDrafts(dir, service.slice(0, -1), cipher, async (url, init) => {
    calls.push(url)
    assert.equal(init.credentials, 'include')
    assert.equal(init.redirect, 'error')
    if (url.endsWith('auth/state')) return auth()
    assert.deepEqual(JSON.parse(String(init.body)), { content: note.content, pinned: true })
    return Response.json({ id: 1 }, { status: 201 })
  })
  await Promise.all([queue.sync(), queue.sync()])
  assert.deepEqual(calls, [service + 'api/auth/state', service + 'api/notes'])
  assert.equal(openDrafts(dir, service, cipher, fetch).status().count, 0)
})

test('普通 POST 前先持久化待核对标记，丢回执或重启不能盲重发', async t => {
  const dir = temp(t)
  let posts = 0
  let barrier = ''
  const queue = openDrafts(dir, service, cipher, async (url) => {
    if (url.endsWith('auth/state')) return auth()
    posts++
    barrier = openDrafts(dir, service, cipher, fetch).status().review?.state ?? ''
    throw Error('lost response')
  })
  queue.save(note)
  await queue.sync()
  await queue.sync(true)
  assert.equal(posts, 1)
  assert.equal(barrier, 'uncertain')
  const saved = queue.status().review!
  assert.equal(saved.content, note.content)
  assert.throws(() => queue.save(null, 'wrong'))
  queue.save(null, saved.id)
  assert.equal(queue.status().count, 0)
})

test('复盘只发摘要，按故障编号安全重试；同编号不同正文保留冲突', async t => {
  const sent: unknown[] = []
  let remote = 'different'
  const queue = openDrafts(temp(t), service, cipher, async (url, init) => {
    if (url.endsWith('auth/state')) return auth()
    if (init.method === 'POST') {
      sent.push([url, JSON.parse(String(init.body))])
      if (sent.length === 1) throw Error('lost response')
      return Response.json({ noteId: 9 })
    }
    return Response.json({ note: { id: 9, content: remote } })
  })
  for (const incident of ['0', '01', '../', '9007199254740992']) {
    assert.throws(() => queue.save({ ...review, incident }))
  }
  queue.save(review)
  await queue.sync()
  await queue.sync()
  await queue.sync()
  assert.deepEqual(sent, Array(2).fill([service + 'api/incidents/17/note', { content: review.content }]))
  const conflict = queue.status().review!
  assert.equal(conflict.state, 'conflict')
  remote = 'ABC'
  queue.save(review, conflict.id)
  await queue.sync()
  assert.equal(queue.status().count, 0)
})

test('未登录、演示和 401 暂停；校验失败保留本地且不回显响应', async t => {
  const replies = [Response.json({ authed: false }), Response.json({ authed: true, demo: {} }),
    auth(), new Response(null, { status: 401 }), auth(), new Response('sensitive', { status: 400 })]
  const q = openDrafts(temp(t), service, cipher, async () => replies.shift()!)
  q.save(note)
  for (let i = 0; i < 3; i++) {
    await q.sync()
    assert.equal(q.status().connection, 'login')
    assert.equal(q.status().review, undefined)
  }
  await q.sync()
  assert.equal(q.status().review?.state, 'rejected')
  assert.ok(!JSON.stringify(q.status()).includes('sensitive'))
})

test('暂缓核对不删除草稿，复盘不能改走普通便签接口', async t => {
  const dir = temp(t)
  const q = openDrafts(dir, service, cipher, async url =>
    url.endsWith('auth/state') ? auth() : new Response(null, { status: 400 }))
  q.save(review)
  q.save(note)
  await q.sync()
  const first = q.status().review!
  assert.equal(first.incident, review.incident)
  assert.throws(() => q.save(note, first.id))
  const second = q.status(first.id).review!
  assert.equal(second.content, note.content)
  assert.equal(q.status(second.id).review?.id, first.id)
  assert.equal(openDrafts(dir, service, cipher, fetch).status().count, 2)
})

test('普通便签确认后落盘失败，重启仍须核对，不能自动重发', async t => {
  const dir = temp(t)
  let fail = false
  const q = openDrafts(dir, service, {
    ...cipher,
    encryptString(value) {
      if (fail) throw Error('storage unavailable')
      return cipher.encryptString(value)
    },
  }, async url => {
    if (url.endsWith('auth/state')) return auth()
    fail = true
    return Response.json({ id: 4 }, { status: 201 })
  })
  q.save(note)
  await q.sync()
  assert.equal(q.status().connection, 'storage')
  const restored = openDrafts(dir, service, cipher, fetch)
  assert.equal(restored.status().review?.state, 'uncertain')
})

test('加密失败不写明文，损坏文件不覆盖', t => {
  const dir = temp(t)
  assert.throws(() => openDrafts(dir, service, { ...cipher, isEncryptionAvailable: () => false }, fetch))
  const q = openDrafts(dir, service, { ...cipher, encryptString() { throw Error() } }, fetch)
  assert.throws(() => q.save(note))
  assert.equal(q.status().count, 0)
  assert.deepEqual(readdirSync(dir), [])
  openDrafts(dir, service, cipher, fetch).save(note)
  const file = join(dir, readdirSync(dir)[0])
  writeFileSync(file, 'broken')
  assert.throws(() => openDrafts(dir, service, cipher, fetch))
  assert.equal(readFileSync(file, 'utf8'), 'broken')
})
