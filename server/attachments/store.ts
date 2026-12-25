// 便签附件的存取与回收：本地 data/uploads/<id>.<ext> 或对象存储 <prefix><id>.<ext>，外加 attachments 表。
// 「正文是唯一真相」这条规矩全在这里实现（syncNoteAttachments / sweepAttachments）。
//
// 两处存储的分工：写入看当前配置（storage().config.driver），读取看行里记的 storage 列 ——
// 这样从本地切到对象存储后，老附件照样能打开，不用先搬数据。
//
// 多对多归属（v7）：note_attachments 记「正文 -> 附件」的全部关系，
// attachments.note_id 只留作首次绑定的兼容缓存；orphaned_at 记最后一次解绑的时间。
// 任何永久删除前都按 attachmentIdsIn 复核全部正文，宁可多留，绝不误删仍被引用的附件。
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { DATA_DIR, all, get, run, nowIso, withTransaction } from '../db.js'
import { sha256Hex } from '../storage/sigv4.js'
import { quotaBytes, storage } from '../storage/index.js'
import { attachmentIdsIn, FALLBACK_FILE, MAX_UPLOAD_BYTES, parseByteRange, sniffFile, uploadFileName } from './core.js'

/** 本地附件真身目录。跟着库一起进备份包（见 server/backup/collect.ts），否则换机恢复全是破图 */
export const UPLOAD_DIR = join(DATA_DIR, 'uploads')

/** 正文里没人引用后还留多久（给「删了又想粘回来」留后悔窗口） */
export const ORPHAN_TTL_DAYS = 7

export type AttachmentStorage = 'local' | 's3'

export type AttachmentRow = {
  id: number
  note_id: number | null
  kind: string
  mime: string
  ext: string
  bytes: number
  name: string
  storage: AttachmentStorage
  object_key: string | null
  sha256: string | null
  created_at: string
  orphaned_at: string | null
}

const COLS = 'id, note_id, kind, mime, ext, bytes, name, storage, object_key, sha256, created_at, orphaned_at'

/** 附件总量满了。路由据此回 507，别让用户以为是自己网络坏了 */
export class AttachmentQuotaError extends Error {
  bytes: number
  quota: number
  constructor(bytes: number, quota: number) {
    super('附件空间已满')
    this.name = 'AttachmentQuotaError'
    this.bytes = bytes
    this.quota = quota
  }
}

export class AttachmentTooLargeError extends Error {
  constructor(maxBytes: number) {
    super('文件太大，单个上限 ' + Math.round(maxBytes / (1024 * 1024)) + ' MB')
    this.name = 'AttachmentTooLargeError'
  }
}

export class AttachmentEmptyError extends Error {
  constructor() {
    super('空文件')
    this.name = 'AttachmentEmptyError'
  }
}

export class AttachmentUploadBusyError extends Error {
  constructor(limit: number) {
    super('当前上传并发已达上限（' + limit + '），请稍后重试')
    this.name = 'AttachmentUploadBusyError'
  }
}

export class AttachmentIdleTimeoutError extends Error {
  constructor() {
    super('上传超时（长时间未收到数据）')
    this.name = 'AttachmentIdleTimeoutError'
  }
}

/** 单进程同时允许的流式上传数（避免并发 1 GB 撑爆内存与磁盘 IO） */
export const MAX_CONCURRENT_UPLOADS = 4
/** 单块读取空闲超时（毫秒）：慢但持续传输的大文件不受影响，卡死的连接会及时回收 */
export const UPLOAD_IDLE_TIMEOUT_MS = 120_000
/** 魔数嗅探只需要文件开头一小段，不必缓冲整个文件 */
const SNIFF_HEAD_BYTES = 4096

let activeUploads = 0
let reservedBytes = 0

/** 测试/诊断：查看当前在途上传并发与预留配额 */
export function uploadInflightStats(): { active: number; reservedBytes: number } {
  return { active: activeUploads, reservedBytes }
}

/** 等 stream.write() 落盘完成（同时尊重 backpressure，防止大文件把写缓冲区撑爆） */
function writeChunk(ws: ReturnType<typeof createWriteStream>, chunk: Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false
    const done = (err?: Error | null) => {
      if (settled) return
      settled = true
      ws.off('error', onErr)
      ws.off('drain', onDrain)
      if (err) reject(err)
      else resolve()
    }
    const onErr = (err: Error) => done(err)
    const onDrain = () => done()
    ws.once('error', onErr)
    const ok = ws.write(chunk, (err) => {
      if (err) done(err)
      else if (ok) done()
    })
    if (!ok) ws.once('drain', onDrain)
  })
}

function closeWriteStream(ws: ReturnType<typeof createWriteStream>): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false
    const onErr = (err: Error) => {
      if (settled) return
      settled = true
      reject(err)
    }
    const onDone = () => {
      if (settled) return
      settled = true
      ws.off('error', onErr)
      resolve()
    }
    ws.once('error', onErr)
    ws.end(onDone)
  })
}

function destroyStreamAndWait(s: { destroyed: boolean; closed?: boolean; destroy(): void; once(ev: string, fn: () => void): unknown }): Promise<void> {
  if (s.closed) return Promise.resolve()
  return new Promise((resolve) => {
    let settled = false
    const done = () => { if (!settled) { settled = true; resolve() } }
    s.once('close', done)
    s.once('error', done)
    try { s.destroy() } catch { done() }
    setTimeout(done, 500).unref?.()
  })
}

function destroyWriteStream(ws: ReturnType<typeof createWriteStream>): Promise<void> {
  if (ws.closed || (ws.destroyed && !ws.writable)) return Promise.resolve()
  return destroyStreamAndWait(ws)
}

function cancelReaderSafely(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  return Promise.race([
    Promise.resolve().then(() => reader.cancel()).catch(() => {}),
    new Promise<void>((resolve) => { setTimeout(resolve, 250).unref?.() }),
  ])
}

function readWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (timeoutMs <= 0) return reader.read()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      void cancelReaderSafely(reader)
      reject(new AttachmentIdleTimeoutError())
    }, timeoutMs)
    reader.read().then(
      (res) => { clearTimeout(timer); resolve(res) },
      (err) => { clearTimeout(timer); reject(err) },
    )
  })
}

/**
 * 流式存一个附件（B4）：
 *   1. 限制并发上传数、预留配额，边读边校验单文件上限与 15 GiB 总配额；
 *   2. 一遍读取同时写临时文件 + 增量计算 sha256 + 截取头部做魔数嗅探；
 *   3. 本地驱动直接 rename 原子落盘，S3 驱动以临时文件流 + 预计算 sha256 直传（零整文件内存驻留、不重复哈希）；
 *   4. 任何失败或中断都会删除临时文件、回滚数据库行并释放预留配额。
 */
export async function saveAttachmentStream(input: {
  stream: ReadableStream<Uint8Array> | null
  declaredBytes?: number
  maxBytes?: number
  idleTimeoutMs?: number
  kind?: string
  mime?: string
  ext?: string
  name?: string
  noteId?: number | null
}): Promise<AttachmentRow> {
  if (!input.stream) throw new AttachmentEmptyError()
  const maxBytes = input.maxBytes ?? MAX_UPLOAD_BYTES
  const idleTimeoutMs = input.idleTimeoutMs ?? UPLOAD_IDLE_TIMEOUT_MS
  const declared = typeof input.declaredBytes === 'number' && Number.isFinite(input.declaredBytes) && input.declaredBytes > 0
    ? Math.floor(input.declaredBytes)
    : 0

  if (activeUploads >= MAX_CONCURRENT_UPLOADS) {
    throw new AttachmentUploadBusyError(MAX_CONCURRENT_UPLOADS)
  }
  if (declared > maxBytes) {
    throw new AttachmentTooLargeError(maxBytes)
  }

  const quota = quotaBytes()
  const baseUsed = totalAttachmentBytes()
  if (declared > 0 && baseUsed + reservedBytes + declared > quota) {
    throw new AttachmentQuotaError(baseUsed + reservedBytes + declared, quota)
  }

  activeUploads++
  let myReserved = declared
  reservedBytes += myReserved

  let tmp: string | null = null
  let ws: ReturnType<typeof createWriteStream> | null = null
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
  const hasher = createHash('sha256')
  const headChunks: Buffer[] = []
  let headLen = 0
  let total = 0
  let insertedId: number | null = null
  let wsClosed = false
  let tmpRenamed = false

  try {
    // H1：所有可能抛错的资源获取全部放在 try 内，确保 100% 走 finally 回滚 activeUploads 与 reservedBytes
    reader = input.stream.getReader()
    ensureUploadDir()
    tmp = join(UPLOAD_DIR, '.upload-' + randomUUID() + '.tmp')
    // H2：先用 fs/promises.open 获取文件句柄再建流，并立刻挂 error 监听，杜绝未捕获 'error' 崩溃
    const fh = await open(tmp, 'wx')
    ws = fh.createWriteStream()
    ws.on('error', () => { /* 实际错误由 writeChunk / closeWriteStream 捕获处理 */ })

    for (;;) {
      const { done, value } = await readWithIdleTimeout(reader, idleTimeoutMs)
      if (done) break
      if (!value || value.byteLength === 0) continue

      const nextTotal = total + value.byteLength
      if (nextTotal > maxBytes) {
        void cancelReaderSafely(reader)
        throw new AttachmentTooLargeError(maxBytes)
      }
      // M1：运行期基于 baseUsed + reservedBytes 增量校验，消除每块一次同步 SELECT SUM(bytes)
      if (nextTotal > myReserved) {
        const extra = nextTotal - myReserved
        if (baseUsed + reservedBytes + extra > quota) {
          void cancelReaderSafely(reader)
          throw new AttachmentQuotaError(baseUsed + reservedBytes + extra, quota)
        }
        reservedBytes += extra
        myReserved += extra
      }

      if (headLen < SNIFF_HEAD_BYTES) {
        const need = SNIFF_HEAD_BYTES - headLen
        const slice = value.byteLength > need ? value.subarray(0, need) : value
        headChunks.push(Buffer.from(slice))
        headLen += slice.byteLength
      }
      hasher.update(value)
      await writeChunk(ws, value)
      total = nextTotal
    }

    await closeWriteStream(ws)
    wsClosed = true

    if (total === 0) throw new AttachmentEmptyError()

    // 落库前再复核一次 DB 实际已用总量（防极端并发误差）
    const latestUsed = totalAttachmentBytes()
    if (latestUsed + (reservedBytes - myReserved) + total > quota) {
      throw new AttachmentQuotaError(latestUsed + (reservedBytes - myReserved) + total, quota)
    }

    const sniffed = (input.kind && input.mime && input.ext)
      ? { kind: input.kind, mime: input.mime, ext: input.ext }
      : (sniffFile(Buffer.concat(headChunks)) ?? FALLBACK_FILE)
    const sha256 = hasher.digest('hex')
    const driver = storage().config.driver
    const now = nowIso()

    const { id } = run(
      'INSERT INTO attachments (note_id, kind, mime, ext, bytes, name, storage, object_key, sha256, created_at, orphaned_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      input.noteId ?? null,
      sniffed.kind,
      sniffed.mime,
      sniffed.ext,
      total,
      input.name ?? '',
      driver,
      null,
      sha256,
      now,
      now, // 刚上传还没进正文，先按孤儿计时；syncNoteAttachments 绑定后会清空
    )
    insertedId = id

    if (driver === 's3') {
      const key = storageKey(id, sniffed.ext)
      const rs = createReadStream(tmp)
      rs.on('error', () => { /* 由 putObject / destroy 兜底 */ })
      try {
        await storage().client!.putObject(
          key,
          rs,
          sniffed.mime,
          { contentLength: total, payloadHash: sha256 },
        )
      } finally {
        // H3：无论 fetch 是否消费流，都显式销毁并等 close，防止 Windows EPERM 留孤儿临时文件
        await destroyStreamAndWait(rs)
      }
      run('UPDATE attachments SET object_key = ? WHERE id = ?', key, id)
    } else {
      const target = join(UPLOAD_DIR, uploadFileName(id, sniffed.ext))
      renameSync(tmp, target)
      tmpRenamed = true
    }

    return get<AttachmentRow>('SELECT ' + COLS + ' FROM attachments WHERE id = ?', id)!
  } catch (err) {
    if (ws && !wsClosed) {
      await destroyWriteStream(ws)
      wsClosed = true
    }
    if (insertedId !== null) {
      const row = findAttachment(insertedId)
      if (row) {
        try { rmSync(attachmentPath(row), { force: true }) } catch { /* ignore */ }
      }
      run('DELETE FROM attachments WHERE id = ?', insertedId)
    }
    throw err
  } finally {
    if (reader) {
      try { reader.releaseLock() } catch { /* ignore */ }
    }
    if (ws && !wsClosed) {
      await destroyWriteStream(ws)
    }
    if (tmp && !tmpRenamed) {
      try { rmSync(tmp, { force: true }) } catch { /* ignore */ }
    }
    reservedBytes -= myReserved
    activeUploads--
  }
}

export function ensureUploadDir(): void {
  mkdirSync(UPLOAD_DIR, { recursive: true })
}

export function attachmentPath(row: Pick<AttachmentRow, 'id' | 'ext'>): string {
  return join(UPLOAD_DIR, uploadFileName(row.id, row.ext))
}

/** 对象键：前缀 + id.ext（键只由我们生成，不掺用户文件名） */
export function storageKey(id: number, ext: string): string {
  return storage().config.prefix + uploadFileName(id, ext)
}

/** 已经用掉多少字节（本地 + 对象存储一起算，配额是总量） */
export function totalAttachmentBytes(): number {
  const row = get<{ n: number | null }>('SELECT SUM(bytes) AS n FROM attachments')
  return Number(row?.n ?? 0)
}

/**
 * 存一个附件：先插行拿 id（文件名要用 id），再写字节。
 * 写失败就把行删掉，不留半条记录；配额先算，别等传完 1 GB 才说满了。
 */
export async function saveAttachment(input: {
  data: Buffer
  kind: string
  mime: string
  ext: string
  name?: string
  noteId?: number | null
}): Promise<AttachmentRow> {
  const quota = quotaBytes()
  const used = totalAttachmentBytes()
  if (used + input.data.length > quota) throw new AttachmentQuotaError(used + input.data.length, quota)

  const driver = storage().config.driver
  const now = nowIso()
  const { id } = run(
    'INSERT INTO attachments (note_id, kind, mime, ext, bytes, name, storage, object_key, sha256, created_at, orphaned_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    input.noteId ?? null,
    input.kind,
    input.mime,
    input.ext,
    input.data.length,
    input.name ?? '',
    driver,
    null,
    sha256Hex(input.data),
    now,
    now, // 刚上传还没进正文，先按孤儿计时；syncNoteAttachments 绑定后会清空
  )
  try {
    if (driver === 's3') {
      const key = storageKey(id, input.ext)
      await storage().client!.putObject(key, input.data, input.mime)
      run('UPDATE attachments SET object_key = ? WHERE id = ?', key, id)
    } else {
      ensureUploadDir()
      const target = join(UPLOAD_DIR, uploadFileName(id, input.ext))
      const tmp = target + '.tmp'
      writeFileSync(tmp, input.data)
      renameSync(tmp, target)
    }
  } catch (err) {
    try { rmSync(join(UPLOAD_DIR, uploadFileName(id, input.ext)), { force: true }) } catch { /* ignore */ }
    run('DELETE FROM attachments WHERE id = ?', id)
    throw err
  }
  return get<AttachmentRow>('SELECT ' + COLS + ' FROM attachments WHERE id = ?', id)!
}

export function findAttachment(id: number): AttachmentRow | null {
  return get<AttachmentRow>('SELECT ' + COLS + ' FROM attachments WHERE id = ?', id) ?? null
}

/** 读本地文件；行还在但文件没了（手工删过 data/uploads）就返回 null，由路由给 404 */
export function readAttachmentFile(row: AttachmentRow): Buffer | null {
  if (row.storage !== 'local') return null
  const p = attachmentPath(row)
  if (!existsSync(p)) return null
  try { return readFileSync(p) } catch { return null }
}

export type AttachmentBlob = {
  /** 200 = 整份，206 = 一段（Range），416 = 区间越界 */
  status: number
  size: number
  contentRange?: string
  body: ReadableStream<Uint8Array> | null
}

/**
 * 打开一个附件给路由流式转发。
 * 本地走 createReadStream（1 GB 视频不会一次读进内存），对象存储直接把 undici 的流转手过去。
 */
export async function openAttachment(row: AttachmentRow, rangeHeader?: string | null): Promise<AttachmentBlob | null> {
  if (row.storage === 's3') {
    if (!row.object_key) return null
    const range = String(rangeHeader ?? '').trim()
    const res = await storage().client!.getObject(row.object_key, range || undefined)
    const size = Number(res.headers['content-length'] ?? 0)
    return {
      status: res.status === 206 ? 206 : 200,
      size,
      contentRange: res.headers['content-range'],
      body: res.body,
    }
  }

  const path = attachmentPath(row)
  if (!existsSync(path)) return null
  const size = statSync(path).size
  const parsed = parseByteRange(rangeHeader, size)
  if (parsed === 'invalid') return { status: 416, size: 0, body: null }
  if (!parsed) {
    return {
      status: 200,
      size,
      body: Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>,
    }
  }
  const len = parsed.end - parsed.start + 1
  return {
    status: 206,
    size: len,
    contentRange: 'bytes ' + parsed.start + '-' + parsed.end + '/' + size,
    body: Readable.toWeb(createReadStream(path, { start: parsed.start, end: parsed.end })) as ReadableStream<Uint8Array>,
  }
}

/** 删真身：本地删文件，对象存储删对象。返回是否删成功；失败保留行以便下次清扫重试 */
async function removeBlob(row: AttachmentRow): Promise<boolean> {
  if (row.storage === 's3') {
    if (!row.object_key) return true
    try {
      await storage().client!.deleteObject(row.object_key)
      return true
    } catch (err) {
      console.error('[attachments] 删除对象失败 ' + row.object_key + '：' + (err instanceof Error ? err.message : String(err)))
      return false
    }
  }
  try { rmSync(attachmentPath(row), { force: true }); return true } catch { return false }
}

/** 正文里真正引用了这个附件的所有便签 id（正文是唯一真相，删除前必查） */
function referencedNoteIds(attachmentId: number, exceptNoteId: number | null = null): number[] {
  const notes = all<{ id: number; content: string }>('SELECT id, content FROM notes')
  return notes
    .filter((n) => Number(n.id) !== exceptNoteId && attachmentIdsIn(n.content).includes(attachmentId))
    .map((n) => Number(n.id))
}

/** 扫全部正文，得到被引用的附件 id 集合 + 每个附件对应的便签 id */
function scanNoteReferences(): { byNote: Array<{ id: number; ids: number[] }>; notesByAttachment: Map<number, number[]> } {
  const notes = all<{ id: number; content: string }>('SELECT id, content FROM notes')
  const byNote = notes.map((n) => ({ id: Number(n.id), ids: attachmentIdsIn(n.content) }))
  const notesByAttachment = new Map<number, number[]>()
  for (const note of byNote) {
    for (const aid of note.ids) {
      const list = notesByAttachment.get(aid)
      if (list) list.push(note.id)
      else notesByAttachment.set(aid, [note.id])
    }
  }
  return { byNote, notesByAttachment }
}

/**
 * 按当前 note_attachments 关系校正某个附件的 note_id 缓存与 orphaned_at。
 * 有任意便签引用 → 清空 orphaned_at；最后一次解绑 → 记下 orphaned_at（已有则保留原起点）。
 */
function reconcileAttachment(attachmentId: number, now: string, exceptNoteId: number | null = null): void {
  // 正文复核：发现笔记里还引用但关联表漏了，补上（自愈）
  const fromContent = referencedNoteIds(attachmentId, exceptNoteId)
  for (const noteId of fromContent) {
    run('INSERT OR IGNORE INTO note_attachments (note_id, attachment_id, created_at) VALUES (?, ?, ?)', noteId, attachmentId, now)
  }
  const linked = all<{ note_id: number }>('SELECT note_id FROM note_attachments WHERE attachment_id = ?', attachmentId)
    .map((r) => Number(r.note_id))
  if (linked.length) {
    const row = get<{ note_id: number | null }>('SELECT note_id FROM attachments WHERE id = ?', attachmentId)
    const first = row?.note_id !== null && row?.note_id !== undefined && linked.includes(row.note_id)
      ? row.note_id
      : linked[0]
    run('UPDATE attachments SET note_id = ?, orphaned_at = NULL WHERE id = ?', first, attachmentId)
  } else {
    run('UPDATE attachments SET note_id = NULL, orphaned_at = COALESCE(orphaned_at, ?) WHERE id = ?', now, attachmentId)
  }
}

/**
 * 删便签并回收其附件（路由用）：**先在事务里删便签行并解绑关联、给无剩余引用的附件标记 orphaned_at**，
 * 再在事务外删真身。彻底消除「删真身期间原便签仍可被并发读取/复制」的竞态窗口。
 * 对象删除失败时保留行（带 orphaned_at），下次清扫会重试。
 */
export async function deleteNoteAndAttachments(noteId: number): Promise<number> {
  const candidates = withTransaction(() => {
    const ids = new Set<number>([
      ...all<{ attachment_id: number }>('SELECT attachment_id FROM note_attachments WHERE note_id = ?', noteId).map((r) => Number(r.attachment_id)),
      ...all<{ id: number }>('SELECT id FROM attachments WHERE note_id = ?', noteId).map((r) => Number(r.id)),
    ])
    run('DELETE FROM notes WHERE id = ?', noteId)
    const now = nowIso()
    for (const id of ids) reconcileAttachment(id, now)
    return [...ids]
  })

  let removed = 0
  for (const id of candidates) {
    const row = findAttachment(id)
    if (!row || !row.orphaned_at) continue // 仍被其他便签引用
    if (referencedNoteIds(id).length) continue
    const ok = await removeBlob(row)
    if (!ok) continue // 保留待重试记录
    withTransaction(() => {
      if (referencedNoteIds(id).length) return
      run('DELETE FROM attachments WHERE id = ?', id)
      removed++
    })
  }
  return removed
}

/**
 * 只解绑某条便签名下的附件（供已有调用方使用；路由请用 deleteNoteAndAttachments 以消除竞态）。
 * 别的便签正文还引用则只解绑、不删真身；对象删除失败时保留行以便下次清扫重试。
 */
export async function deleteAttachmentsForNote(noteId: number): Promise<number> {
  const candidates = new Set<number>([
    ...all<{ attachment_id: number }>('SELECT attachment_id FROM note_attachments WHERE note_id = ?', noteId).map((r) => Number(r.attachment_id)),
    ...all<{ id: number }>('SELECT id FROM attachments WHERE note_id = ?', noteId).map((r) => Number(r.id)),
  ])
  let removed = 0
  for (const id of candidates) {
    const row = findAttachment(id)
    if (!row) continue
    // 复核全部正文：除本便签外还有人引用就只解绑，绝不删真身
    const others = referencedNoteIds(id, noteId)
    withTransaction(() => {
      run('DELETE FROM note_attachments WHERE note_id = ? AND attachment_id = ?', noteId, id)
      reconcileAttachment(id, nowIso(), noteId)
    })
    if (others.length) continue
    const ok = await removeBlob(row)
    if (!ok) continue // 保留待重试记录
    withTransaction(() => {
      // 删除真身期间可能有新便签引用了它，删行前再确认一次
      if (referencedNoteIds(id, noteId).length) {
        reconcileAttachment(id, nowIso(), noteId)
        return
      }
      run('DELETE FROM attachments WHERE id = ?', id)
      removed++
    })
  }
  return removed
}

/**
 * 正文变了：把 note_attachments 与正文引用对齐（调用方已在事务里时用本函数）。
 * 正文里删掉的附件立刻变孤儿（记 orphaned_at，7 天后清扫），新引用的附件绑到这条便签上。
 */
export function syncNoteAttachmentsInTx(noteId: number, content: string): void {
  const now = nowIso()
  const existing = new Set(all<{ id: number }>('SELECT id FROM attachments').map((r) => Number(r.id)))
  const wanted = attachmentIdsIn(content).filter((id) => existing.has(id))
  const affected = new Set<number>(wanted)
  for (const r of all<{ attachment_id: number }>('SELECT attachment_id FROM note_attachments WHERE note_id = ?', noteId)) {
    affected.add(Number(r.attachment_id))
  }
  for (const r of all<{ id: number }>('SELECT id FROM attachments WHERE note_id = ?', noteId)) {
    affected.add(Number(r.id))
  }

  run('DELETE FROM note_attachments WHERE note_id = ?', noteId)
  for (const id of wanted) {
    run('INSERT OR IGNORE INTO note_attachments (note_id, attachment_id, created_at) VALUES (?, ?, ?)', noteId, id, now)
  }
  for (const id of affected) reconcileAttachment(id, now)
}

/** 独立调用入口：正文、标签与关联由路由包在同一个事务里提交 */
export function syncNoteAttachments(noteId: number, content: string): void {
  withTransaction(() => syncNoteAttachmentsInTx(noteId, content))
}

/**
 * 清扫：先按全部正文复核多对多关联，再回收「最后一次解绑满 ttlDays 天」的附件；
 * 顺手清掉 data/uploads 里库里没登记的野文件（比如迁移失败留下的）。
 * 对象删除失败时保留行，下次清扫重试；绝不删仍被正文引用的附件。
 */
export async function sweepAttachments(now = Date.now(), ttlDays = ORPHAN_TTL_DAYS): Promise<number> {
  const iso = new Date(now).toISOString()
  // 每次清扫都先把 note_attachments 与正文对齐，避免任何遗漏或陈旧关联
  withTransaction(() => {
    const { byNote, notesByAttachment } = scanNoteReferences()
    const existing = new Set(all<{ id: number }>('SELECT id FROM attachments').map((r) => Number(r.id)))
    run('DELETE FROM note_attachments')
    const insert = (noteId: number, aid: number) =>
      run('INSERT OR IGNORE INTO note_attachments (note_id, attachment_id, created_at) VALUES (?, ?, ?)', noteId, aid, iso)
    for (const note of byNote) {
      for (const aid of note.ids) if (existing.has(aid)) insert(note.id, aid)
    }
    for (const att of all<{ id: number; note_id: number | null; created_at: string }>('SELECT id, note_id, created_at FROM attachments')) {
      const linked = notesByAttachment.get(att.id) ?? []
      if (linked.length) {
        const first = att.note_id !== null && linked.includes(att.note_id) ? att.note_id : linked[0]
        run('UPDATE attachments SET note_id = ?, orphaned_at = NULL WHERE id = ?', first, att.id)
      } else {
        // 无引用且此前没记过解绑时间：以本次清扫的 now 作为起点，保证完整 7 天宽限期
        run('UPDATE attachments SET note_id = NULL, orphaned_at = COALESCE(orphaned_at, ?) WHERE id = ?', iso, att.id)
      }
    }
  })

  const cutoff = new Date(now - ttlDays * 86400_000).toISOString()
  const stale = all<AttachmentRow>(
    'SELECT ' + COLS + ' FROM attachments WHERE orphaned_at IS NOT NULL AND orphaned_at < ?',
    cutoff,
  )
  let deleted = 0
  for (const row of stale) {
    if (referencedNoteIds(row.id).length) continue
    const ok = await removeBlob(row)
    if (!ok) continue
    withTransaction(() => {
      if (referencedNoteIds(row.id).length) return
      run('DELETE FROM attachments WHERE id = ?', row.id)
      deleted++
    })
  }

  ensureUploadDir()
  const known = new Set(all<{ id: number }>('SELECT id FROM attachments').map((r) => Number(r.id)))
  const tmpStaleCutoff = now - 24 * 3600_000
  let strays = 0
  for (const name of readdirSync(UPLOAD_DIR)) {
    // H3 兜底：超过 24 小时的 .upload-*.tmp 孤儿临时文件一并清理
    if (/^\.upload-.*\.tmp$/.test(name)) {
      const p = join(UPLOAD_DIR, name)
      try {
        if (statSync(p).mtimeMs < tmpStaleCutoff) { rmSync(p, { force: true }); strays++ }
      } catch { /* ignore */ }
      continue
    }
    const m = /^(\d+)\.[a-z0-9]+$/.exec(name)
    if (!m) continue
    if (known.has(Number(m[1]))) continue
    try { rmSync(join(UPLOAD_DIR, name), { force: true }); strays++ } catch { /* ignore */ }
  }
  return deleted + strays
}

let bootTimer: ReturnType<typeof setTimeout> | null = null
let timer: ReturnType<typeof setInterval> | null = null

/** 关服务时调：停掉开机 1 分钟后的首扫与 24 小时周期（重复调用无害）。 */
export function stopAttachmentSweep(): void {
  if (bootTimer) clearTimeout(bootTimer)
  if (timer) clearInterval(timer)
  bootTimer = null
  timer = null
}

/**
 * 每天扫一次（启动 1 分钟后先跑一次）。unref 掉，不挡进程退出。
 * 返回 stop（startServer 收集起来、close() 时调）；已经在跑时不会再挂第二份。
 */
export function startAttachmentSweep(intervalMs = 24 * 3600_000): () => void {
  if (timer) return stopAttachmentSweep
  const tick = () => {
    void sweepAttachments()
      .then((n) => { if (n) console.log('  清理未引用附件  ->  ' + n + ' 个') })
      .catch((err) => {
        console.error('[attachments] 清理失败：' + (err instanceof Error ? err.message : String(err)))
      })
  }
  bootTimer = setTimeout(tick, 60_000)
  bootTimer.unref()
  timer = setInterval(tick, intervalMs)
  timer.unref()
  return stopAttachmentSweep
}
