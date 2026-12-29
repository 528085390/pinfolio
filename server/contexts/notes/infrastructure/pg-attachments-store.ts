import { t } from '../../../i18n.js'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { ConflictError } from '../../../shared/domain/errors.js'
import type { QueryExecutor, UnitOfWork } from '../../../shared/domain/unit-of-work.js'
import { quotaBytes, storage } from '../../../storage/index.js'
import {
  attachmentIdsIn,
  FALLBACK_FILE,
  MAX_UPLOAD_BYTES,
  sniffFile,
  uploadFileName,
} from '../domain/attachments.js'
import {
  AttachmentEmptyError,
  AttachmentIdleTimeoutError,
  AttachmentQuotaError,
  AttachmentTooLargeError,
  AttachmentUploadBusyError,
  MAX_CONCURRENT_UPLOADS,
  ORPHAN_TTL_DAYS,
  UPLOAD_DIR,
  UPLOAD_IDLE_TIMEOUT_MS,
} from '../../../attachments/constants.js'

export {
  AttachmentEmptyError,
  AttachmentIdleTimeoutError,
  AttachmentQuotaError,
  AttachmentTooLargeError,
  AttachmentUploadBusyError,
  MAX_CONCURRENT_UPLOADS,
  ORPHAN_TTL_DAYS,
  UPLOAD_IDLE_TIMEOUT_MS,
}

export type AttachmentState = 'pending' | 'ready' | 'deleting' | 'failed'
export type AttachmentStorageDriver = 'local' | 's3'

export type PgAttachmentRow = {
  id: number
  note_id: number | null
  kind: string
  mime: string
  ext: string
  bytes: number
  name: string
  storage: AttachmentStorageDriver
  object_key: string | null
  sha256: string | null
  state: AttachmentState
  created_at: string
  orphaned_at: string | null
}

export const SWEEP_ADVISORY_LOCK_KEY = 'pinfolio_attachment_sweep'

export type PgAdvisoryLockProvider = {
  withClient<T>(fn: (client: QueryExecutor & { markBroken?: (err: Error) => void }) => Promise<T>): Promise<T>
}

export type PgAttachmentSweepReport = {
  claimed: number
  deleted: number
  failed: number
  failedIds: number[]
  skipped?: boolean
}

export type PgAttachmentAuditDiff = {
  noteId: number
  attachmentId: number
}

export type PgAttachmentAuditDangling = {
  noteId: number
  attachmentId: number
  reason: 'missing' | 'not_ready'
  state?: AttachmentState
}

export type PgAttachmentAuditReport = {
  ok: boolean
  checkedNotes: number
  checkedLinks: number
  missingInJoin: PgAttachmentAuditDiff[]
  staleInJoin: PgAttachmentAuditDiff[]
  danglingRefs: PgAttachmentAuditDangling[]
}

export type PgAttachmentStoreOptions = {
  uploadDir?: string
  quotaBytes?: () => number
  driver?: AttachmentStorageDriver
  prefix?: string
  lockPool?: PgAdvisoryLockProvider
  s3Client?: {
    putObject: (
      key: string,
      body: NodeJS.ReadableStream | Buffer,
      mime: string,
      opts?: { contentLength?: number; payloadHash?: string },
    ) => Promise<unknown>
    deleteObject: (key: string) => Promise<unknown>
  }
}

export const ZOMBIE_TTL_HOURS = 24
const SNIFF_HEAD_BYTES = 4096

const COLS =
  'id, note_id, kind, mime, ext, bytes, name, storage, object_key, sha256, state, created_at, orphaned_at'

let activePgUploads = 0
let reservedPgBytes = 0

/** 诊断/测试：查看 PG 流式上传当前并发数与预留配额字节数。 */
export function pgUploadInflightStats(): { active: number; reservedBytes: number } {
  return { active: activePgUploads, reservedBytes: reservedPgBytes }
}

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString()
  return String(value)
}

function toIsoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null
  return toIso(value)
}

function mapAttachmentRow(row: any): PgAttachmentRow {
  return {
    id: Number(row.id),
    note_id: row.note_id === null || row.note_id === undefined ? null : Number(row.note_id),
    kind: String(row.kind),
    mime: String(row.mime),
    ext: String(row.ext),
    bytes: Number(row.bytes),
    name: String(row.name ?? ''),
    storage: row.storage === 's3' ? 's3' : 'local',
    object_key: row.object_key === null || row.object_key === undefined ? null : String(row.object_key),
    sha256: row.sha256 === null || row.sha256 === undefined ? null : String(row.sha256),
    state: row.state as AttachmentState,
    created_at: toIso(row.created_at),
    orphaned_at: toIsoOrNull(row.orphaned_at),
  }
}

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
      ws.off('error', onErr)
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

function destroyStreamAndWait(s: {
  destroyed: boolean
  closed?: boolean
  destroy(): void
  once(ev: string, fn: () => void): unknown
}): Promise<void> {
  if (s.closed) return Promise.resolve()
  return new Promise((resolve) => {
    let settled = false
    const done = () => {
      if (!settled) {
        settled = true
        resolve()
      }
    }
    s.once('close', done)
    s.once('error', done)
    try {
      s.destroy()
    } catch {
      done()
    }
    setTimeout(done, 500).unref?.()
  })
}

function destroyWriteStream(ws: ReturnType<typeof createWriteStream>): Promise<void> {
  if (ws.closed || (ws.destroyed && !ws.writable)) return Promise.resolve()
  return destroyStreamAndWait(ws)
}

function cancelReaderSafely(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  return Promise.race([
    Promise.resolve()
      .then(() => reader.cancel())
      .catch(() => {}),
    new Promise<void>((resolve) => {
      setTimeout(resolve, 250).unref?.()
    }),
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
      (res) => {
        clearTimeout(timer)
        resolve(res)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

async function totalPgAttachmentBytes(exec: QueryExecutor): Promise<number> {
  const res = await exec.query<{ n: string | number | null }>(
    `SELECT COALESCE(SUM(bytes), 0) AS n FROM attachments WHERE state IN ('pending', 'ready', 'deleting')`,
  )
  return Number(res.rows[0]?.n ?? 0)
}

function resolveUploadDir(opts?: PgAttachmentStoreOptions): string {
  return opts?.uploadDir ?? UPLOAD_DIR
}

function resolveDriver(opts?: PgAttachmentStoreOptions): AttachmentStorageDriver {
  return opts?.driver ?? storage().config.driver
}

function resolvePrefix(opts?: PgAttachmentStoreOptions): string {
  return opts?.prefix ?? storage().config.prefix
}

function resolveQuota(opts?: PgAttachmentStoreOptions): number {
  return opts?.quotaBytes ? opts.quotaBytes() : quotaBytes()
}

function resolveS3Client(opts?: PgAttachmentStoreOptions) {
  return opts?.s3Client ?? storage().client!
}

/**
 * 便签正文附件绑定/解绑（在调用方的 PG 事务内执行）：
 * - 以 note_attachments 为唯一引用真源；
 * - 对候选附件行按 id 升序加 FOR UPDATE 行锁，防死锁且防与清扫并发竞态；
 * - 仅允许绑定 state = 'ready' 的附件；若引用的附件存在且处于 pending/deleting/failed，抛 409 ConflictError；
 * - 新绑定附件若处于宽限期（orphaned_at IS NOT NULL），同事务清零；
 * - 解绑后若仍有其他便签引用则不动；若无任何引用则设置 orphaned_at = NOW() 进入 7 天宽限期（绝不立即删真身）。
 */
export async function syncNoteAttachmentsPgInTx(
  exec: QueryExecutor,
  noteId: number,
  content: string,
  now = new Date().toISOString(),
): Promise<void> {
  const wanted = attachmentIdsIn(content)
  const wantedSet = new Set(wanted)

  const prevRes = await exec.query<{ attachment_id: string | number }>(
    'SELECT attachment_id FROM note_attachments WHERE note_id = $1',
    [noteId],
  )
  const affectedSet = new Set<number>(wanted)
  for (const r of prevRes.rows) affectedSet.add(Number(r.attachment_id))
  const allIds = [...affectedSet].sort((a, b) => a - b)

  const stateById = new Map<number, { state: AttachmentState; orphanedAt: string | null }>()
  if (allIds.length > 0) {
    const lockedRes = await exec.query<{
      id: string | number
      state: AttachmentState
      orphaned_at: Date | string | null
    }>(
      `SELECT id, state, orphaned_at
       FROM attachments
       WHERE id = ANY($1::bigint[])
       ORDER BY id ASC
       FOR UPDATE`,
      [allIds],
    )
    for (const r of lockedRes.rows) {
      stateById.set(Number(r.id), {
        state: r.state,
        orphanedAt: toIsoOrNull(r.orphaned_at),
      })
    }
  }

  // 校验所有本次要绑定的附件：存在但非 ready 一律拒绝
  const bindableIds: number[] = []
  for (const id of wanted) {
    const info = stateById.get(id)
    if (!info) continue
    if (info.state !== 'ready') {
      throw new ConflictError(t('附件 {id} 当前状态为 {state}，禁止绑定', { id, state: info.state }))
    }
    bindableIds.push(id)
  }

  await exec.query('DELETE FROM note_attachments WHERE note_id = $1', [noteId])

  for (const id of bindableIds) {
    await exec.query(
      `INSERT INTO note_attachments (note_id, attachment_id, created_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (note_id, attachment_id) DO NOTHING`,
      [noteId, id, now],
    )
    if (stateById.get(id)?.orphanedAt !== null) {
      await exec.query(
        `UPDATE attachments
         SET orphaned_at = NULL
         WHERE id = $1 AND state = 'ready' AND orphaned_at IS NOT NULL`,
        [id],
      )
    }
  }

  // 检查本次被解绑的附件：仍有引用不动，无引用则标记 orphaned_at 进入宽限期
  for (const id of allIds) {
    if (wantedSet.has(id)) continue
    const info = stateById.get(id)
    if (!info || info.state !== 'ready') continue
    const refRes = await exec.query<{ one: number }>(
      'SELECT 1 AS one FROM note_attachments WHERE attachment_id = $1 LIMIT 1',
      [id],
    )
    if (refRes.rows.length === 0) {
      await exec.query(
        `UPDATE attachments
         SET orphaned_at = COALESCE(orphaned_at, $2)
         WHERE id = $1 AND state = 'ready'`,
        [id, now],
      )
    }
  }
}

/**
 * 便签删除时解绑其全部附件引用（在删除 note 行的同一 PG 事务内调用）：
 * 仍有其他便签引用的附件绝不动；无剩余引用的附件置 orphaned_at = NOW() 进入 7 天宽限期。
 */
export async function unbindNoteAttachmentsPgInTx(
  exec: QueryExecutor,
  noteId: number,
  now = new Date().toISOString(),
): Promise<number[]> {
  const prevRes = await exec.query<{ attachment_id: string | number }>(
    'SELECT attachment_id FROM note_attachments WHERE note_id = $1',
    [noteId],
  )
  const affectedIds = [...new Set(prevRes.rows.map((r) => Number(r.attachment_id)))].sort((a, b) => a - b)
  if (affectedIds.length === 0) return []

  await exec.query('DELETE FROM note_attachments WHERE note_id = $1', [noteId])

  await exec.query(
    `SELECT id FROM attachments WHERE id = ANY($1::bigint[]) ORDER BY id ASC FOR UPDATE`,
    [affectedIds],
  )

  for (const id of affectedIds) {
    const refRes = await exec.query<{ one: number }>(
      'SELECT 1 AS one FROM note_attachments WHERE attachment_id = $1 LIMIT 1',
      [id],
    )
    if (refRes.rows.length === 0) {
      await exec.query(
        `UPDATE attachments
         SET orphaned_at = COALESCE(orphaned_at, $2)
         WHERE id = $1 AND state = 'ready'`,
        [id, now],
      )
    }
  }
  return affectedIds
}

/**
 * PostgreSQL 17 附件存储适配器（状态机：pending -> ready / failed；deleting 由安全清扫驱动）。
 */
export class PgAttachmentsStore {
  constructor(
    private readonly db: QueryExecutor,
    private readonly uow: UnitOfWork,
    private readonly opts: PgAttachmentStoreOptions = {},
  ) {}

  attachmentPath(row: Pick<PgAttachmentRow, 'id' | 'ext'>): string {
    return join(resolveUploadDir(this.opts), uploadFileName(row.id, row.ext))
  }

  storageKey(id: number, ext: string): string {
    return resolvePrefix(this.opts) + uploadFileName(id, ext)
  }

  async findAttachment(id: number): Promise<PgAttachmentRow | null> {
    const res = await this.db.query<any>(
      `SELECT ${COLS} FROM attachments WHERE id = $1`,
      [id],
    )
    return res.rows[0] ? mapAttachmentRow(res.rows[0]) : null
  }

  /**
   * 三阶段流式上传（严禁在流式 I/O 期间占用 PG 事务连接）：
   * 1. 插入 attachments 行（state = 'pending', bytes = 0, object_key = ''）拿到 id；
   * 2. 事务外单遍流式落临时文件并增量计算 SHA-256、嗅探魔数、校验字节上限与总配额；
   *    S3 驱动直接将临时文件流上传对象存储；
   * 3. 成功后原子 rename（local）并更新 PG 行为 state = 'ready'；
   *    失败则清理临时文件/半成品对象、将 PG 行标记为 state = 'failed' 并释放配额与并发计数。
   */
  async saveAttachmentStream(input: {
    stream: ReadableStream<Uint8Array> | null
    declaredBytes?: number
    maxBytes?: number
    idleTimeoutMs?: number
    kind?: string
    mime?: string
    ext?: string
    name?: string
    noteId?: number | null
  }): Promise<PgAttachmentRow> {
    if (!input.stream) throw new AttachmentEmptyError()
    const maxBytes = input.maxBytes ?? MAX_UPLOAD_BYTES
    const idleTimeoutMs = input.idleTimeoutMs ?? UPLOAD_IDLE_TIMEOUT_MS
    const declared =
      typeof input.declaredBytes === 'number' &&
      Number.isFinite(input.declaredBytes) &&
      input.declaredBytes > 0
        ? Math.floor(input.declaredBytes)
        : 0

    if (activePgUploads >= MAX_CONCURRENT_UPLOADS) {
      throw new AttachmentUploadBusyError(MAX_CONCURRENT_UPLOADS)
    }
    if (declared > maxBytes) {
      throw new AttachmentTooLargeError(maxBytes)
    }

    const quota = resolveQuota(this.opts)
    const baseUsed = await totalPgAttachmentBytes(this.db)
    if (declared > 0 && baseUsed + reservedPgBytes + declared > quota) {
      throw new AttachmentQuotaError(baseUsed + reservedPgBytes + declared, quota)
    }

    activePgUploads++
    let myReserved = declared
    reservedPgBytes += myReserved

    const uploadDir = resolveUploadDir(this.opts)
    const driver = resolveDriver(this.opts)
    let tmp: string | null = null
    let ws: ReturnType<typeof createWriteStream> | null = null
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
    const hasher = createHash('sha256')
    const headChunks: Buffer[] = []
    let headLen = 0
    let total = 0
    let insertedId: number | null = null
    let s3UploadedKey: string | null = null
    let wsClosed = false
    let tmpRenamed = false
    let localFinalPath: string | null = null

    try {
      // 阶段 1：短事务/单语句插入 pending 占位行拿到 id
      const now = new Date().toISOString()
      const initRes = await this.db.query<{ id: string | number }>(
        `INSERT INTO attachments (
           note_id, kind, mime, ext, bytes, name, storage, object_key, sha256, state, created_at, orphaned_at
         ) VALUES ($1, $2, $3, $4, 0, $5, $6, '', NULL, 'pending', $7, $7)
         RETURNING id`,
        [
          input.noteId ?? null,
          input.kind ?? 'file',
          input.mime ?? 'application/octet-stream',
          input.ext ?? 'bin',
          input.name ?? '',
          driver,
          now,
        ],
      )
      insertedId = Number(initRes.rows[0].id)

      // 阶段 2：事务外单遍流式写入临时文件 + 算 SHA-256 + 魔数嗅探
      reader = input.stream.getReader()
      mkdirSync(uploadDir, { recursive: true })
      tmp = join(uploadDir, '.upload-' + randomUUID() + '.tmp')
      const fh = await open(tmp, 'wx')
      ws = fh.createWriteStream()
      ws.on('error', () => {
        /* 实际错误由 writeChunk / closeWriteStream 捕获 */
      })

      for (;;) {
        const { done, value } = await readWithIdleTimeout(reader, idleTimeoutMs)
        if (done) break
        if (!value || value.byteLength === 0) continue

        const nextTotal = total + value.byteLength
        if (nextTotal > maxBytes) {
          void cancelReaderSafely(reader)
          throw new AttachmentTooLargeError(maxBytes)
        }
        if (nextTotal > myReserved) {
          const extra = nextTotal - myReserved
          if (baseUsed + reservedPgBytes + extra > quota) {
            void cancelReaderSafely(reader)
            throw new AttachmentQuotaError(baseUsed + reservedPgBytes + extra, quota)
          }
          reservedPgBytes += extra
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

      const latestUsed = await totalPgAttachmentBytes(this.db)
      if (latestUsed + (reservedPgBytes - myReserved) + total > quota) {
        throw new AttachmentQuotaError(latestUsed + (reservedPgBytes - myReserved) + total, quota)
      }

      const sniffed =
        input.kind && input.mime && input.ext
          ? { kind: input.kind, mime: input.mime, ext: input.ext }
          : (sniffFile(Buffer.concat(headChunks)) ?? FALLBACK_FILE)
      const sha256 = hasher.digest('hex')

      let objectKey = ''
      if (driver === 's3') {
        objectKey = this.storageKey(insertedId, sniffed.ext)
        // [M1] 进入 putObject 前记录 key，确保超时/中断抛错时 catch 也能执行 best-effort 清理
        s3UploadedKey = objectKey
        const rs = createReadStream(tmp)
        rs.on('error', () => {
          /* 由 putObject / destroy 兜底 */
        })
        try {
          await resolveS3Client(this.opts).putObject(objectKey, rs, sniffed.mime, {
            contentLength: total,
            payloadHash: sha256,
          })
        } finally {
          await destroyStreamAndWait(rs)
        }
      } else {
        const finalName = uploadFileName(insertedId, sniffed.ext)
        localFinalPath = join(uploadDir, finalName)
        renameSync(tmp, localFinalPath)
        tmpRenamed = true
        objectKey = finalName
      }

      // 阶段 3：原子更新状态为 ready
      const readyRes = await this.db.query<any>(
        `UPDATE attachments
         SET kind = $2,
             mime = $3,
             ext = $4,
             bytes = $5,
             storage = $6,
             object_key = $7,
             sha256 = $8,
             state = 'ready'
         WHERE id = $1 AND state = 'pending'
         RETURNING ${COLS}`,
        [insertedId, sniffed.kind, sniffed.mime, sniffed.ext, total, driver, objectKey, sha256],
      )
      if (readyRes.rows.length === 0) {
        throw new ConflictError(t('附件 {insertedId} 发布失败：状态已变更', { insertedId }))
      }
      return mapAttachmentRow(readyRes.rows[0])
    } catch (err) {
      if (ws && !wsClosed) {
        await destroyWriteStream(ws)
        wsClosed = true
      }
      if (localFinalPath) {
        try {
          rmSync(localFinalPath, { force: true })
        } catch {
          /* ignore */
        }
      }
      if (s3UploadedKey) {
        try {
          await resolveS3Client(this.opts).deleteObject(s3UploadedKey)
        } catch {
          /* ignore best-effort cleanup */
        }
      }
      if (insertedId !== null) {
        try {
          await this.db.query(
            `UPDATE attachments SET state = 'failed' WHERE id = $1 AND state = 'pending'`,
            [insertedId],
          )
        } catch {
          /* 不覆盖原始错误 */
        }
      }
      throw err
    } finally {
      if (reader) {
        try {
          reader.releaseLock()
        } catch {
          /* ignore */
        }
      }
      if (ws && !wsClosed) {
        await destroyWriteStream(ws)
      }
      if (tmp && !tmpRenamed) {
        try {
          rmSync(tmp, { force: true })
        } catch {
          /* ignore */
        }
      }
      reservedPgBytes -= myReserved
      activePgUploads--
    }
  }

  /** 默认删除真身实现（本地文件或 S3 对象），本地路径强制穿越校验 [M3]。 */
  private async defaultRemoveBlob(row: PgAttachmentRow): Promise<void> {
    if (row.storage === 's3') {
      if (!row.object_key) return
      await resolveS3Client(this.opts).deleteObject(row.object_key)
      return
    }
    const uploadDir = resolveUploadDir(this.opts)
    let target: string
    if (row.object_key) {
      if (
        row.object_key.includes('..') ||
        row.object_key.includes('/') ||
        row.object_key.includes('\\') ||
        row.object_key.includes('\0') ||
        isAbsolute(row.object_key)
      ) {
        throw new Error(t('非法的本地附件 object_key：{object_key}', { object_key: row.object_key }))
      }
      target = join(uploadDir, row.object_key)
    } else {
      target = this.attachmentPath(row)
    }
    const baseDir = resolve(uploadDir)
    const resolvedTarget = resolve(target)
    if (!resolvedTarget.startsWith(baseDir + sep)) {
      throw new Error(t('附件删除路径越界：{resolvedTarget}', { resolvedTarget }))
    }
    if (existsSync(resolvedTarget)) {
      rmSync(resolvedTarget, { force: true })
    }
  }

  /**
   * 安全异步清扫（全集群会话级咨询锁单飞互斥 + 三阶段状态机）：
   * 0. 最外层在独立连接上获取 pg_try_advisory_lock(hashtext('pinfolio_attachment_sweep'))，
   *    未抢到则立即安全跳过；finally 同连接 pg_advisory_unlock 并校验返回 true，失败 markBroken 销毁连接。
   * 1. 短事务 + FOR UPDATE SKIP LOCKED 锁定已过宽限期的孤儿 ready 行、僵尸 pending/failed 行或残留 deleting 行，
   *    原子更新为 state = 'deleting' 并提交（此后任何并发便签编辑均无法再绑定）；
   * 2. 事务外逐个删除本地文件或 S3 对象；
   * 3. 成功删除对象 → DELETE 元数据行；对象删除失败 → 转 state = 'failed' 保留元数据以便下次重试。
   */
  async sweepPgAttachments(opts: {
    now?: number
    ttlDays?: number
    zombieTtlHours?: number
    batchSize?: number
    lockPool?: PgAdvisoryLockProvider
    removeBlob?: (row: PgAttachmentRow) => Promise<void>
  } = {}): Promise<PgAttachmentSweepReport> {
    const maybeUow = this.uow as unknown as Partial<PgAdvisoryLockProvider>
    const lockProvider =
      opts.lockPool ??
      this.opts.lockPool ??
      (typeof maybeUow?.withClient === 'function' ? (maybeUow as PgAdvisoryLockProvider) : null)

    if (!lockProvider) {
      return this.runSweepBody(opts)
    }

    return lockProvider.withClient(async (lockClient) => {
      const lockRes = await lockClient.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock(hashtext($1)) AS locked',
        [SWEEP_ADVISORY_LOCK_KEY],
      )
      if (!lockRes.rows[0]?.locked) {
        return { claimed: 0, deleted: 0, failed: 0, failedIds: [], skipped: true }
      }
      try {
        return await this.runSweepBody(opts)
      } finally {
        try {
          const unlockRes = await lockClient.query<{ unlocked: boolean }>(
            'SELECT pg_advisory_unlock(hashtext($1)) AS unlocked',
            [SWEEP_ADVISORY_LOCK_KEY],
          )
          if (!unlockRes.rows[0]?.unlocked) {
            lockClient.markBroken?.(
              new Error(`pg_advisory_unlock returned false for ${SWEEP_ADVISORY_LOCK_KEY}`),
            )
          }
        } catch (unlockErr) {
          lockClient.markBroken?.(
            unlockErr instanceof Error ? unlockErr : new Error(String(unlockErr)),
          )
        }
      }
    })
  }

  private async runSweepBody(opts: {
    now?: number
    ttlDays?: number
    zombieTtlHours?: number
    batchSize?: number
    removeBlob?: (row: PgAttachmentRow) => Promise<void>
  }): Promise<PgAttachmentSweepReport> {
    const now = opts.now ?? Date.now()
    const ttlDays = opts.ttlDays ?? ORPHAN_TTL_DAYS
    const zombieTtlHours = opts.zombieTtlHours ?? ZOMBIE_TTL_HOURS
    const batchSize = opts.batchSize ?? 100
    const orphanCutoff = new Date(now - ttlDays * 86400_000).toISOString()
    const zombieCutoff = new Date(now - zombieTtlHours * 3600_000).toISOString()

    const claimed = await this.uow.withTransaction(async () => {
      const sel = await this.db.query<any>(
        `SELECT ${COLS}
         FROM attachments a
         WHERE (
           (
             a.state = 'ready'
             AND a.orphaned_at IS NOT NULL
             AND a.orphaned_at <= $1
             AND NOT EXISTS (SELECT 1 FROM note_attachments na WHERE na.attachment_id = a.id)
           )
           OR (
             a.state = 'failed'
             AND a.orphaned_at IS NOT NULL
             AND a.orphaned_at <= $1
             AND NOT EXISTS (SELECT 1 FROM note_attachments na WHERE na.attachment_id = a.id)
           )
           OR (
             a.state IN ('pending', 'failed')
             AND a.created_at <= $2
             AND NOT EXISTS (SELECT 1 FROM note_attachments na WHERE na.attachment_id = a.id)
           )
           OR (
             a.state = 'deleting'
             AND (
               (a.orphaned_at IS NOT NULL AND a.orphaned_at <= $1)
               OR a.created_at <= $2
             )
             AND NOT EXISTS (SELECT 1 FROM note_attachments na WHERE na.attachment_id = a.id)
           )
         )
         AND NOT EXISTS (
           SELECT 1 FROM inbox_attachments ia WHERE ia.attachment_id = a.id AND ia.state = 'staging'
         )
         ORDER BY a.id ASC
         LIMIT $3
         FOR UPDATE OF a SKIP LOCKED`,
        [orphanCutoff, zombieCutoff, batchSize],
      )
      if (sel.rows.length === 0) return [] as PgAttachmentRow[]
      const rows = sel.rows.map(mapAttachmentRow)
      const ids = rows.map((r) => r.id)
      await this.db.query(
        `UPDATE attachments SET state = 'deleting' WHERE id = ANY($1::bigint[])`,
        [ids],
      )
      return rows.map((r) => ({ ...r, state: 'deleting' as AttachmentState }))
    })

    const removeBlob = opts.removeBlob ?? ((r) => this.defaultRemoveBlob(r))
    let deleted = 0
    const failedIds: number[] = []

    for (const row of claimed) {
      let ok = false
      try {
        await removeBlob(row)
        ok = true
      } catch {
        ok = false
      }
      if (ok) {
        try {
          await this.db.query(
            `DELETE FROM attachments WHERE id = $1 AND state = 'deleting'`,
            [row.id],
          )
          deleted++
        } catch {
          failedIds.push(row.id)
        }
      } else {
        try {
          await this.db.query(
            `UPDATE attachments SET state = 'failed' WHERE id = $1 AND state = 'deleting'`,
            [row.id],
          )
        } catch {
          // 保持 failedIds 计数并继续收尾其余行
        }
        failedIds.push(row.id)
      }
    }

    return {
      claimed: claimed.length,
      deleted,
      failed: failedIds.length,
      failedIds,
    }
  }

  /**
   * 周期性只读一致性审计：
   * 核对全部便签正文 attachmentIdsIn 与 note_attachments 是否一致，输出差异报告（不再暴力全表重建）。
   */
  async auditPgAttachments(): Promise<PgAttachmentAuditReport> {
    const notesRes = await this.db.query<{ id: string | number; content: string }>(
      'SELECT id, content FROM notes ORDER BY id ASC',
    )
    const joinRes = await this.db.query<{ note_id: string | number; attachment_id: string | number }>(
      'SELECT note_id, attachment_id FROM note_attachments ORDER BY note_id ASC, attachment_id ASC',
    )
    const attRes = await this.db.query<{ id: string | number; state: AttachmentState }>(
      'SELECT id, state FROM attachments',
    )

    const attState = new Map<number, AttachmentState>()
    for (const r of attRes.rows) attState.set(Number(r.id), r.state)

    const joinSet = new Set<string>()
    const joinPairs: Array<{ noteId: number; attachmentId: number }> = []
    for (const r of joinRes.rows) {
      const noteId = Number(r.note_id)
      const attachmentId = Number(r.attachment_id)
      joinSet.add(`${noteId}:${attachmentId}`)
      joinPairs.push({ noteId, attachmentId })
    }

    const contentSet = new Set<string>()
    const missingInJoin: PgAttachmentAuditDiff[] = []
    const danglingRefs: PgAttachmentAuditDangling[] = []

    for (const note of notesRes.rows) {
      const noteId = Number(note.id)
      const ids = attachmentIdsIn(note.content)
      for (const attachmentId of ids) {
        const key = `${noteId}:${attachmentId}`
        contentSet.add(key)
        const state = attState.get(attachmentId)
        if (!state) {
          danglingRefs.push({ noteId, attachmentId, reason: 'missing' })
          continue
        }
        if (state !== 'ready') {
          danglingRefs.push({ noteId, attachmentId, reason: 'not_ready', state })
          continue
        }
        if (!joinSet.has(key)) {
          missingInJoin.push({ noteId, attachmentId })
        }
      }
    }

    const staleInJoin: PgAttachmentAuditDiff[] = []
    for (const pair of joinPairs) {
      if (!contentSet.has(`${pair.noteId}:${pair.attachmentId}`)) {
        staleInJoin.push(pair)
      }
    }

    return {
      ok: missingInJoin.length === 0 && staleInJoin.length === 0 && danglingRefs.length === 0,
      checkedNotes: notesRes.rows.length,
      checkedLinks: joinPairs.length,
      missingInJoin,
      staleInJoin,
      danglingRefs,
    }
  }
}

export async function sweepPgAttachments(
  db: QueryExecutor,
  uow: UnitOfWork,
  opts: Parameters<PgAttachmentsStore['sweepPgAttachments']>[0] & PgAttachmentStoreOptions = {},
): Promise<PgAttachmentSweepReport> {
  return new PgAttachmentsStore(db, uow, opts).sweepPgAttachments(opts)
}

export async function auditPgAttachments(
  db: QueryExecutor,
  uow: UnitOfWork,
): Promise<PgAttachmentAuditReport> {
  return new PgAttachmentsStore(db, uow).auditPgAttachments()
}
