// A1 回归：多张便签共用同一个附件（本地 + 模拟 S3），删除/编辑/推进时间/清扫后仍可下载。
// 真开临时库（PINBOARD_DATA 指到 %TEMP%），不碰 data/pinboard.db。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'

const DIR = mkdtempSync(join(tmpdir(), 'pinfolio-att-shared-'))
process.env.PINBOARD_DATA = DIR
process.env.S3_DRIVER = 'local'

const store = await import('../../server/attachments/store.js')
const { run, get, all } = await import('../../server/db.js')
const { notesRoute } = await import('../../server/routes/notes.js')
const { __setStorageForTests, __resetStorageForTests } = await import('../../server/storage/index.js')

after(() => { try { rmSync(DIR, { recursive: true, force: true }) } catch { /* ignore */ } })

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
const app = new Hono()
app.route('/api/notes', notesRoute)

async function api(method: string, path: string, body?: any) {
  const res = await app.request(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  return { status: res.status, json: await res.json() as any }
}

function markdownFor(id: number): string {
  return '看图\n\n![](/api/attachments/' + id + ') #共享'
}

async function readBlobBytes(row: any): Promise<Buffer | null> {
  const blob = await store.openAttachment(row)
  if (!blob || !blob.body) return null
  return Buffer.from(await new Response(blob.body).arrayBuffer())
}

test('本地驱动：A/B 共用附件，删 A、推进时间并清扫后 B 仍可下载；最后解绑满 7 天才回收', async () => {
  const row = await store.saveAttachment({ data: PNG, kind: 'image', mime: 'image/png', ext: 'png' })
  const a = await api('POST', '/api/notes', { content: markdownFor(row.id) })
  const b = await api('POST', '/api/notes', { content: markdownFor(row.id) })
  assert.equal(a.status, 201)
  assert.equal(b.status, 201)

  // 正文、标签、多对多关联在同一事务提交
  const links = all<{ note_id: number; attachment_id: number }>(
    'SELECT note_id, attachment_id FROM note_attachments WHERE attachment_id = ? ORDER BY note_id', row.id,
  ).map((r) => ({ note_id: Number(r.note_id), attachment_id: Number(r.attachment_id) }))
  assert.deepEqual(links, [
    { note_id: a.json.id, attachment_id: row.id },
    { note_id: b.json.id, attachment_id: row.id },
  ])
  assert.equal(get<{ n: number }>("SELECT COUNT(*) AS n FROM note_tags WHERE note_id = ? AND tag_id IN (SELECT id FROM tags WHERE name = '共享')", a.json.id)?.n, 1)

  // 永久删 A：B 仍引用，真身与行都保留
  const del = await api('DELETE', '/api/notes/' + a.json.id)
  assert.equal(del.status, 200)
  assert.ok(store.findAttachment(row.id))
  assert.equal(store.findAttachment(row.id)?.orphaned_at, null)
  assert.deepEqual(await readBlobBytes(row), PNG)

  // 把解绑时间推进到 30 天前再清扫：正文复核必须挡住删除
  const oldIso = new Date(Date.now() - 30 * 86400_000).toISOString()
  run('UPDATE attachments SET orphaned_at = ? WHERE id = ?', oldIso, row.id)
  await store.sweepAttachments()
  assert.ok(store.findAttachment(row.id))
  assert.equal(store.findAttachment(row.id)?.orphaned_at, null)
  assert.deepEqual(await readBlobBytes(row), PNG)

  // 编辑 B 移除原文链接 → 记 orphaned_at（不是立刻删）
  const edit = await api('PATCH', '/api/notes/' + b.json.id, { content: '没有图了' })
  assert.equal(edit.status, 200)
  const orphaned = store.findAttachment(row.id)?.orphaned_at
  assert.ok(orphaned, '最后一次解绑应记录 orphaned_at')
  await store.sweepAttachments()
  assert.ok(store.findAttachment(row.id), '未满 7 天不回收')
  assert.ok(existsSync(store.attachmentPath(row)))

  // 推进 8 天再清扫 → 回收真身与行
  run('UPDATE attachments SET orphaned_at = ? WHERE id = ?', new Date(Date.now() - 8 * 86400_000).toISOString(), row.id)
  await store.sweepAttachments()
  assert.equal(store.findAttachment(row.id), null)
  assert.equal(existsSync(store.attachmentPath(row)), false)
})

test('模拟 S3：共享附件删除失败保留待重试记录，重试成功后对象与行一起清掉', async () => {
  const objects = new Map<string, Buffer>()
  let failDelete = true
  const deletes: string[] = []
  const fakeClient: any = {
    bucket: 'pinfolio',
    endpoint: 'http://fake',
    objectUrl: (key: string) => 'http://fake/pinfolio/' + key,
    async putObject(key: string, body: Uint8Array) {
      objects.set(key, Buffer.from(body))
      return { etag: 'etag' }
    },
    async getObject(key: string) {
      const data = objects.get(key) ?? Buffer.alloc(0)
      return { status: 200, headers: { 'content-length': String(data.length) }, body: new Response(new Uint8Array(data)).body }
    },
    async headObject(key: string) {
      const data = objects.get(key)
      return data ? { size: data.length, contentType: 'image/png' } : null
    },
    async deleteObject(key: string) {
      deletes.push(key)
      if (failDelete) throw new Error('S3 temporarily unavailable')
      objects.delete(key)
    },
  }
  const fakeStorage = {
    config: {
      driver: 's3' as const,
      endpoint: 'http://fake',
      region: 'ap-tokyo-1',
      bucket: 'pinfolio',
      accessKeyId: 'AK',
      secretAccessKey: 'SK',
      prefix: 'att/',
    },
    client: fakeClient,
  }
  __setStorageForTests(fakeStorage as any)
  try {
    const row = await store.saveAttachment({ data: PNG, kind: 'image', mime: 'image/png', ext: 'png' })
    assert.equal(row.storage, 's3')
    const a = await api('POST', '/api/notes', { content: markdownFor(row.id) })
    const b = await api('POST', '/api/notes', { content: markdownFor(row.id) })

    // 删 A：B 还引用，不能删对象
    await api('DELETE', '/api/notes/' + a.json.id)
    assert.ok(objects.has(row.object_key!))

    // 移除 B 的引用：删除失败 → 保留待重试行与对象
    await api('PATCH', '/api/notes/' + b.json.id, { content: '没有图了' })
    run('UPDATE attachments SET orphaned_at = ? WHERE id = ?', new Date(Date.now() - 8 * 86400_000).toISOString(), row.id)
    await store.sweepAttachments()
    assert.ok(store.findAttachment(row.id), '对象删除失败时保留行以便重试')
    assert.ok(objects.has(row.object_key!))

    // 故障恢复后再清扫 → 成功删对象并清行
    failDelete = false
    await store.sweepAttachments()
    assert.equal(store.findAttachment(row.id), null)
    assert.equal(objects.has(row.object_key!), false)
    assert.ok(deletes.includes(row.object_key!))
  } finally {
    __resetStorageForTests()
  }
})

test('清扫前按全部正文复核：即使关联表被清空，仍被引用的附件不会误删', async () => {
  const row = await store.saveAttachment({ data: PNG, kind: 'image', mime: 'image/png', ext: 'png' })
  const note = await api('POST', '/api/notes', { content: markdownFor(row.id) })
  // 模拟关联表损坏 / 未同步
  run('DELETE FROM note_attachments WHERE attachment_id = ?', row.id)
  run('UPDATE attachments SET orphaned_at = ? WHERE id = ?', new Date(Date.now() - 30 * 86400_000).toISOString(), row.id)
  await store.sweepAttachments()
  assert.ok(store.findAttachment(row.id))
  assert.equal(get<{ n: number }>('SELECT COUNT(*) AS n FROM note_attachments WHERE note_id = ? AND attachment_id = ?', note.json.id, row.id)?.n, 1)
  assert.deepEqual(await readBlobBytes(row), PNG)
})

test('attachmentIdsIn：覆盖 URL 编码斜杠与 HTML 实体变体，清扫与删除前都能识别引用', async () => {
  const { attachmentIdsIn } = await import('../../server/attachments/core.js')
  const variants = [
    '/api/attachments/42',
    'attachments/42',
    'attachments%2F42',
    '%2Fattachments%2F42',
    'ATTACHMENTS%2f42',
    'attachments&#47;42',
    '&#47;attachments&#47;42',
    'attachments&#x2F;42',
  ]
  for (const v of variants) {
    assert.deepEqual(attachmentIdsIn('看图 ' + v), [42], v)
  }
  assert.deepEqual(attachmentIdsIn('attachments%2F42 与 attachments%2F43'), [42, 43])
  assert.deepEqual(attachmentIdsIn('attachments%2F420'), [420]) // 前缀不匹配

  // 真实附件 + 编码引用：删 A、推进时间并清扫后 B 仍可下载
  const row = await store.saveAttachment({ data: PNG, kind: 'image', mime: 'image/png', ext: 'png' })
  const a = await api('POST', '/api/notes', { content: markdownFor(row.id) })
  const b = await api('POST', '/api/notes', { content: '![](/api/attachments%2F' + row.id + ')' })
  await api('DELETE', '/api/notes/' + a.json.id)
  run('UPDATE attachments SET orphaned_at = ? WHERE id = ?', new Date(Date.now() - 30 * 86400_000).toISOString(), row.id)
  await store.sweepAttachments()
  assert.ok(store.findAttachment(row.id), '编码引用不能被误判为孤儿')
  assert.deepEqual(await readBlobBytes(row), PNG)
  assert.equal(b.status, 201)
})

test('DELETE 便签：先事务删行并解绑，再异步删真身，消除并发读取/复制竞态', async () => {
  const objects = new Map<string, Buffer>()
  let releaseDelete: (() => void) | null = null
  const started = new Promise<void>((r) => { releaseDelete = r })
  const observed: { noteCount: number; orphanedAt: string | null }[] = []
  const fakeClient: any = {
    bucket: 'pinfolio',
    endpoint: 'http://fake',
    objectUrl: (key: string) => 'http://fake/pinfolio/' + key,
    async putObject(key: string, body: Uint8Array) { objects.set(key, Buffer.from(body)); return { etag: 'etag' } },
    async getObject() { return { status: 200, headers: { 'content-length': '0' }, body: null } },
    async headObject() { return null },
    async deleteObject(key: string) {
      observed.push({
        noteCount: Number(get<{ n: number }>('SELECT COUNT(*) AS n FROM notes WHERE id = ?', noteId)?.n),
        orphanedAt: store.findAttachment(row.id)?.orphaned_at ?? null,
      })
      await started
      objects.delete(key)
    },
  }
  __setStorageForTests({
    config: {
      driver: 's3' as const, endpoint: 'http://fake', region: 'ap-tokyo-1', bucket: 'pinfolio',
      accessKeyId: 'AK', secretAccessKey: 'SK', prefix: 'att/',
    },
    client: fakeClient,
  } as any)
  let noteId = 0
  let row: any
  try {
    row = await store.saveAttachment({ data: PNG, kind: 'image', mime: 'image/png', ext: 'png' })
    const note = await api('POST', '/api/notes', { content: markdownFor(row.id) })
    noteId = note.json.id
    const pending = api('DELETE', '/api/notes/' + noteId)
    // 等删除真身开始（此时应已无便签行，且附件已标记 orphaned_at）
    await new Promise((r) => setTimeout(r, 30))
    releaseDelete!()
    await pending
    assert.equal(observed.length, 1)
    assert.equal(observed[0].noteCount, 0, '删真身期间便签行必须已删除，不可再被读取/复制')
    assert.ok(observed[0].orphanedAt, '解绑时已记录 orphaned_at')
    assert.equal(store.findAttachment(row.id), null)
  } finally {
    releaseDelete!()
    __resetStorageForTests()
  }
})
