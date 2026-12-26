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
  isAsyncEncryptionAvailable: async () => true,
  encryptStringAsync: async (s: string) => Buffer.from('TEST:' + Buffer.from(s).toString('base64')),
  decryptStringAsync: async (b: Buffer) => {
    assert.equal(b.subarray(0, 5).toString(), 'TEST:')
    return { result: Buffer.from(b.toString().slice(5), 'base64').toString(), shouldReEncrypt: false }
  },
}
function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pinfolio-drafts-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('断网落盘，重启按站点隔离；并发同步只提交一次，保留置顶和部署前缀', async t => {
  const dir = temp(t)
  const offline = await openDrafts(dir, service, cipher, async () => { throw Error() })
  await offline.save(note)
  await offline.sync()
  assert.equal(offline.status().connection, 'offline')
  assert.equal((await openDrafts(dir, service + 'other', cipher, fetch)).status().count, 0)
  const bytes = readFileSync(join(dir, readdirSync(dir)[0]))
  assert.equal(bytes.subarray(0, 5).toString(), 'TEST:')
  assert.ok(!bytes.includes(note.content))
  assert.equal(JSON.parse((await cipher.decryptStringAsync(bytes)).result).items[0].content, note.content)
  const calls: string[] = []
  const queue = await openDrafts(dir, service.slice(0, -1), cipher, async (url, init) => {
    calls.push(url)
    assert.equal(init.credentials, 'include')
    assert.equal(init.redirect, 'error')
    if (url.endsWith('auth/state')) return auth()
    assert.deepEqual(JSON.parse(String(init.body)), { content: note.content, pinned: true })
    return Response.json({ id: 1 }, { status: 201 })
  })
  await Promise.all([queue.sync(), queue.sync()])
  assert.deepEqual(calls, [service + 'api/auth/state', service + 'api/notes'])
  assert.equal((await openDrafts(dir, service, cipher, fetch)).status().count, 0)
})

test('普通 POST 前先持久化待核对标记，丢回执或重启不能盲重发', async t => {
  const dir = temp(t)
  let posts = 0
  let barrier = ''
  const queue = await openDrafts(dir, service, cipher, async (url) => {
    if (url.endsWith('auth/state')) return auth()
    posts++
    barrier = (await openDrafts(dir, service, cipher, fetch)).status().review?.state ?? ''
    throw Error('lost response')
  })
  await queue.save(note)
  await queue.sync()
  await queue.sync()
  assert.equal(posts, 1)
  assert.equal(barrier, 'uncertain')
  const saved = queue.status().review!
  assert.equal(saved.content, note.content)
  await assert.rejects(queue.save(null, 'wrong'))
  await queue.save(null, saved.id)
  assert.equal(queue.status().count, 0)
})

test('复盘只发摘要，按故障编号安全重试；同编号不同正文保留冲突', async t => {
  const sent: unknown[] = []
  let remote = 'different'
  const queue = await openDrafts(temp(t), service, cipher, async (url, init) => {
    if (url.endsWith('auth/state')) return auth()
    if (init.method === 'POST') {
      sent.push([url, JSON.parse(String(init.body))])
      if (sent.length === 1) throw Error('lost response')
      return Response.json({ noteId: 9 })
    }
    return Response.json({ note: { id: 9, content: remote } })
  })
  for (const incident of ['0', '01', '../', '9007199254740992']) {
    await assert.rejects(queue.save({ ...review, incident }))
  }
  await queue.save(review)
  await queue.sync()
  await queue.sync()
  await queue.sync()
  assert.deepEqual(sent, Array(2).fill([service + 'api/incidents/17/note', { content: review.content }]))
  const conflict = queue.status().review!
  assert.equal(conflict.state, 'conflict')
  remote = 'ABC'
  await queue.save(review, conflict.id)
  await queue.sync()
  assert.equal(queue.status().count, 0)
})

test('未登录、演示和 401 暂停；校验失败保留本地且不回显响应', async t => {
  const replies = [Response.json({ authed: false }), Response.json({ authed: true, demo: {} }),
    auth(), new Response(null, { status: 401 }), auth(), new Response('sensitive', { status: 400 })]
  const q = await openDrafts(temp(t), service, cipher, async () => replies.shift()!)
  await q.save(note)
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
  const q = await openDrafts(dir, service, cipher, async url =>
    url.endsWith('auth/state') ? auth() : new Response(null, { status: 400 }))
  await q.save(review)
  await q.save(note)
  await q.sync()
  const first = q.status().review!
  assert.equal(first.incident, review.incident)
  await assert.rejects(q.save(note, first.id))
  const second = q.status(first.id).review!
  assert.equal(second.content, note.content)
  assert.equal(q.status(second.id).review?.id, first.id)
  assert.equal((await openDrafts(dir, service, cipher, fetch)).status().count, 2)
})

test('普通便签确认后落盘失败，重启仍须核对，不能自动重发', async t => {
  const dir = temp(t)
  let fail = false
  const q = await openDrafts(dir, service, {
    ...cipher,
    async encryptStringAsync(value) {
      if (fail) throw Error('storage unavailable')
      return cipher.encryptStringAsync(value)
    },
  }, async url => {
    if (url.endsWith('auth/state')) return auth()
    fail = true
    return Response.json({ id: 4 }, { status: 201 })
  })
  await q.save(note)
  await q.sync()
  assert.equal(q.status().connection, 'storage')
  const restored = await openDrafts(dir, service, cipher, fetch)
  assert.equal(restored.status().review?.state, 'uncertain')
})

test('加密失败不写明文，损坏文件不覆盖', async t => {
  const dir = temp(t)
  await assert.rejects(openDrafts(dir, service, { ...cipher, isAsyncEncryptionAvailable: async () => false }, fetch))
  const q = await openDrafts(dir, service, { ...cipher, async encryptStringAsync() { throw Error() } }, fetch)
  await assert.rejects(q.save(note))
  assert.equal(q.status().count, 0)
  assert.deepEqual(readdirSync(dir), [])
  await (await openDrafts(dir, service, cipher, fetch)).save(note)
  const file = join(dir, readdirSync(dir)[0])
  writeFileSync(file, 'broken')
  await assert.rejects(openDrafts(dir, service, cipher, fetch))
  assert.equal(readFileSync(file, 'utf8'), 'broken')
})

test('空队列每次探测会话，掉线、恢复和登录失效均不发 POST', async t => {
  const states = [auth(), null, auth(), Response.json({ authed: false })]
  const calls: string[] = []
  const q = await openDrafts(temp(t), service, cipher, async url => {
    calls.push(url)
    const response = states.shift()
    if (!response) throw Error('offline')
    return response
  })
  for (const expected of ['online', 'offline', 'online', 'login']) {
    await q.sync()
    assert.equal(q.status().connection, expected)
  }
  assert.deepEqual(calls, Array(4).fill(service + 'api/auth/state'))
})

test('并发保存不丢条目，密钥轮换时在返回队列前重加密', async t => {
  const dir = temp(t)
  const q = await openDrafts(dir, service, cipher, fetch)
  await Promise.all([q.save(note), q.save(review)])
  const rotated = await openDrafts(dir, service, {
    ...cipher,
    async decryptStringAsync(b) {
      return { ...await cipher.decryptStringAsync(b), shouldReEncrypt: true }
    },
    async encryptStringAsync(s) { return Buffer.concat([Buffer.from('NEW:'), await cipher.encryptStringAsync(s)]) },
  }, fetch)
  assert.equal(rotated.status().count, 2)
  assert.equal(readFileSync(join(dir, readdirSync(dir)[0])).subarray(0, 9).toString(), 'NEW:TEST:')
})

test('异步加密完成前不确认保存，密钥轮换失败保留原始密文', async t => {
  const dir = temp(t)
  let unlock!: () => void
  const gate = new Promise<void>(resolve => { unlock = resolve })
  const q = await openDrafts(dir, service, {
    ...cipher,
    async encryptStringAsync(s) {
      await gate
      return cipher.encryptStringAsync(s)
    },
  }, fetch)
  const saving = q.save(note)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(q.status().count, 0)
  assert.deepEqual(readdirSync(dir), [])
  unlock()
  await saving
  const file = join(dir, readdirSync(dir)[0])
  const bytes = readFileSync(file)
  await assert.rejects(openDrafts(dir, service, {
    ...cipher,
    async decryptStringAsync(b) {
      return { ...await cipher.decryptStringAsync(b), shouldReEncrypt: true }
    },
    async encryptStringAsync() { throw Error('rotation failed') },
  }, fetch), /rotation failed/)
  assert.deepEqual(readFileSync(file), bytes)
  assert.equal((await openDrafts(dir, service, cipher, fetch)).status().pending?.content, note.content)
})

test('待发项可轮看删除，在途复盘和已发项不能删，并发增删不丢失', async t => {
  const dir = temp(t)
  let start!: () => void
  let finish!: (res: Response) => void
  const started = new Promise<void>(resolve => { start = resolve })
  const response = new Promise<Response>(resolve => { finish = resolve })
  const q = await openDrafts(dir, service, cipher, async url => {
    if (url.endsWith('auth/state')) return auth()
    if (url.endsWith('/note')) {
      start()
      return response
    }
    if (url.endsWith('/notes')) throw Error('lost')
    return Response.json({ note: { id: 4, content: 'ABC' } })
  })
  await q.save(review)
  await q.save(note)
  const first = q.status().pending!
  const second = q.status(first.id).pending!
  assert.equal(second.content, note.content)
  const flight = q.sync()
  await started
  assert.equal(q.status().sending, first.id)
  assert.equal(q.status().pending?.id, second.id)
  await assert.rejects(q.removePending(first.id))
  await Promise.all([q.removePending(second.id), q.save({ ...note, content: 'new' })])
  finish(Response.json({ noteId: 4 }))
  await flight
  await assert.rejects(q.removePending(first.id))
  await assert.rejects(q.removePending(q.status().review!.id))
  const reopened = await openDrafts(dir, service, cipher, fetch)
  assert.equal(reopened.status().count, 1)
  assert.equal(reopened.status().review?.content, 'new')
})

test('429 退避覆盖会话探测和写入，连续限流最长等五分钟', async t => {
  let clock = 0
  let calls = 0
  const q = await openDrafts(temp(t), service, cipher, async url => {
    calls++
    if (calls > 1 && url.endsWith('auth/state')) return auth()
    return new Response(null, { status: 429 })
  }, () => clock)
  await q.save(note)
  await q.sync()
  for (const seconds of [30, 60, 120, 240, 300, 300]) {
    const before = calls
    assert.equal(q.status().connection, 'limited')
    assert.equal(q.status().pending?.content, note.content)
    clock += seconds * 1000 - 1
    await q.sync()
    assert.equal(calls, before)
    clock++
    await q.sync()
    assert.equal(calls, before + 2)
  }
})
