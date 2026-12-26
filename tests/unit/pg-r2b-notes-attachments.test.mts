import { realPg } from './pg-availability.mts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ConflictError } from '../../server/shared/domain/errors.js'
import { migratePg, PgUnitOfWork, type PgConfig } from '../../server/db/pg/index.js'
import { NotesUseCases } from '../../server/contexts/notes/application/notes-use-cases.js'
import { PgNotesRepository } from '../../server/contexts/notes/infrastructure/pg-notes-repository.js'
import {
  auditPgAttachments,
  PgAttachmentsStore,
  pgUploadInflightStats,
  sweepPgAttachments,
} from '../../server/contexts/notes/infrastructure/pg-attachments-store.js'
import { probeTestPg, withTempPgCluster, withTestPgSchema } from '../helpers/pg-test-harness.mts'

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89,
])

function streamFromBytes(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
}

function failingStream(): ReadableStream<Uint8Array> {
  let sent = false
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true
        controller.enqueue(PNG_BYTES.subarray(0, 12))
        return
      }
      controller.error(new Error('simulated stream failure'))
    },
  })
}

async function runWithRealPg<T>(fn: (baseConfig: PgConfig) => Promise<T>): Promise<T> {
  if (process.env.TEST_DATABASE_URL?.trim()) {
    const probe = await probeTestPg()
    if (!probe.available || !probe.baseConfig) {
      throw new Error(probe.reason ?? 'TEST_DATABASE_URL 不可用')
    }
    return fn(probe.baseConfig)
  }
  return withTempPgCluster(fn)
}

test('PG17 R2-B 集成测试：notes CRUD/分页/多对多真源水合 + 共享附件状态机/宽限期/安全清扫/审计', realPg, async () => {
  const uploadDir = mkdtempSync(join(tmpdir(), 'pinfolio-pg-att-test-'))
  try {
    await runWithRealPg(async (baseConfig) => {
      await withTestPgSchema(baseConfig, async (pool) => {
        await migratePg(pool)
        const uow = new PgUnitOfWork(pool)
        const notesRepo = new PgNotesRepository(uow, uow)
        const notesUc = new NotesUseCases(notesRepo)
        const attStore = new PgAttachmentsStore(uow, uow, {
          uploadDir,
          driver: 'local',
          quotaBytes: () => 10 * 1024 * 1024,
        })

        // 准备一条真实资产用于 assetId 筛选测试
        const nowIso = new Date().toISOString()
        const assetRes = await pool.query<{ id: string | number }>(
          `INSERT INTO assets (name, kind, status, created_at, updated_at)
           VALUES ('Mac Mini', 'device', 'active', $1, $1)
           RETURNING id`,
          [nowIso],
        )
        const assetId = Number(assetRes.rows[0].id)

        // ------------------------------------------------------------------
        // 1. notes CRUD / 关键词 / 标签 / 置顶 / 归档 / 关联资产 / 分页 / 批量操作
        // ------------------------------------------------------------------
        {
          const n1 = await notesUc.createNote({
            content: '部署 Pinfolio 到东京 #运维 #PG17',
            pinned: true,
            assetId,
          })
          const n2 = await notesUc.createNote({
            content: '阅读 PostgreSQL MVCC 手册 #学习',
            done: false,
          })
          const n3 = await notesUc.createNote({
            content: '已归档历史记录 #运维',
            archived: true,
          })

          assert.equal(n1.pinned, true)
          assert.equal(n1.archived, false)
          assert.equal(n1.asset?.id, assetId)
          assert.equal(n1.tags.length, 2)

          const activePage = await notesUc.listNotes({ archived: '0' }, '10', '0')
          assert.equal(activePage.total, 2)
          assert.equal(activePage.items[0].id, n1.id)

          const tagFiltered = await notesUc.listNotes({ archived: 'all', tag: '运维' }, '10', '0')
          assert.equal(tagFiltered.total, 2)

          const kwFiltered = await notesUc.listNotes({ archived: '0', q: 'mvcc' }, '10', '0')
          assert.equal(kwFiltered.total, 1)
          assert.equal(kwFiltered.items[0].id, n2.id)

          const assetFiltered = await notesUc.listNotes({ archived: '0', assetId }, '10', '0')
          assert.equal(assetFiltered.total, 1)
          assert.equal(assetFiltered.items[0].id, n1.id)

          const deepPage = await notesUc.listNotes({ archived: 'all' }, '5', '100')
          assert.equal(deepPage.items.length, 0)
          assert.equal(deepPage.total, 3)

          // 置顶与归档切换 + 批量操作
          const patched = await notesUc.updateNote(n2.id, { pinned: true, done: true })
          assert.equal(patched.pinned, true)
          assert.equal(patched.done, true)

          const batchCount = await notesRepo.batchUpdate([n1.id, n2.id], { pinned: false })
          assert.equal(batchCount, 2)
          assert.equal((await notesUc.getNote(n1.id)).pinned, false)
          assert.equal((await notesUc.getNote(n2.id)).pinned, false)

          // 清理阶段 1 数据，保持后续附件测试视角干净
          await notesUc.deleteNote(n1.id)
          await notesUc.deleteNote(n2.id)
          await notesUc.deleteNote(n3.id)
        }

        // ------------------------------------------------------------------
        // 2. 流式上传：pending -> ready & 异常流 pending -> failed 且并发/配额归零
        // ------------------------------------------------------------------
        const expectedSha = createHash('sha256').update(PNG_BYTES).digest('hex')
        const uploaded = await attStore.saveAttachmentStream({
          stream: streamFromBytes(PNG_BYTES),
          declaredBytes: PNG_BYTES.length,
          name: 'pixel.png',
        })
        assert.equal(uploaded.state, 'ready')
        assert.equal(uploaded.bytes, PNG_BYTES.length)
        assert.equal(uploaded.sha256, expectedSha)
        assert.equal(uploaded.kind, 'image')
        assert.equal(uploaded.mime, 'image/png')
        assert.equal(uploaded.ext, 'png')
        assert.equal(existsSync(attStore.attachmentPath(uploaded)), true)
        assert.deepEqual(pgUploadInflightStats(), { active: 0, reservedBytes: 0 })

        // 异常流上传 -> state = 'failed'，配额与并发 100% 归零
        await assert.rejects(
          () => attStore.saveAttachmentStream({
            stream: failingStream(),
            declaredBytes: 1024,
            name: 'broken.png',
          }),
          /simulated stream failure/,
        )
        assert.deepEqual(pgUploadInflightStats(), { active: 0, reservedBytes: 0 })
        const failedRowRes = await pool.query<{ id: string | number; state: string }>(
          `SELECT id, state FROM attachments WHERE name = 'broken.png'`,
        )
        assert.equal(failedRowRes.rows.length, 1)
        assert.equal(failedRowRes.rows[0].state, 'failed')
        const failedAttId = Number(failedRowRes.rows[0].id)

        // 拒绝绑定 failed 附件（且整笔 note create 事务回滚）
        await assert.rejects(
          () => notesUc.createNote({ content: `尝试挂载失败附件 /api/attachments/${failedAttId}` }),
          ConflictError,
        )
        const rollbackCheck = await pool.query<{ n: string | number }>(
          `SELECT COUNT(*) AS n FROM notes WHERE content LIKE '%尝试挂载失败附件%'`,
        )
        assert.equal(Number(rollbackCheck.rows[0].n), 0)

        // ------------------------------------------------------------------
        // 3. 多对多真源水合：attachments.note_id = NULL，仅通过 note_attachments 绑定 A/B
        // ------------------------------------------------------------------
        const noteA = await notesUc.createNote({ content: `便签 A ![](/api/attachments/${uploaded.id})` })
        const noteB = await notesUc.createNote({ content: `便签 B ![](/api/attachments/${uploaded.id})` })

        // 确保 note_id 保持为 NULL，验证完全依赖 note_attachments 水合
        const attAfterBind = await attStore.findAttachment(uploaded.id)
        assert.equal(attAfterBind?.note_id, null)
        assert.equal(attAfterBind?.orphaned_at, null)

        const hydratedA = await notesUc.getNote(noteA.id)
        const hydratedB = await notesUc.getNote(noteB.id)
        assert.equal(hydratedA.attachments.length, 1)
        assert.equal(hydratedA.attachments[0].id, uploaded.id)
        assert.equal(hydratedB.attachments.length, 1)
        assert.equal(hydratedB.attachments[0].id, uploaded.id)

        // ------------------------------------------------------------------
        // 4. 共享附件删除安全 + 7 天宽限期 + 宽限期内重新引用恢复
        // ------------------------------------------------------------------
        // 删 A → 仍被 B 引用 → 不设 orphaned_at、文件完好
        await notesUc.deleteNote(noteA.id)
        const afterDelA = await attStore.findAttachment(uploaded.id)
        assert.equal(afterDelA?.state, 'ready')
        assert.equal(afterDelA?.orphaned_at, null)
        assert.equal(existsSync(attStore.attachmentPath(uploaded)), true)

        // 删 B → 无剩余引用 → orphaned_at 置非空进入 7 天宽限期
        await notesUc.deleteNote(noteB.id)
        const afterDelB = await attStore.findAttachment(uploaded.id)
        assert.equal(afterDelB?.state, 'ready')
        assert.ok(afterDelB?.orphaned_at !== null)
        assert.equal(existsSync(attStore.attachmentPath(uploaded)), true)

        // 宽限期内立即清扫 -> 不删文件和元数据
        const earlySweep = await sweepPgAttachments(uow, uow, { uploadDir, now: Date.now() })
        assert.equal(earlySweep.claimed, 0)
        assert.equal(earlySweep.deleted, 0)
        assert.ok(await attStore.findAttachment(uploaded.id))
        assert.equal(existsSync(attStore.attachmentPath(uploaded)), true)

        // 宽限期内被便签 C 重新引用 -> orphaned_at 归 NULL
        const noteC = await notesUc.createNote({ content: `便签 C 复活 /api/attachments/${uploaded.id}` })
        const afterRevive = await attStore.findAttachment(uploaded.id)
        assert.equal(afterRevive?.state, 'ready')
        assert.equal(afterRevive?.orphaned_at, null)

        // ------------------------------------------------------------------
        // 5. deleting 态禁止绑定 + 超 7 天宽限期清扫 + 对象删除失败转 failed 可重试
        // ------------------------------------------------------------------
        await notesUc.deleteNote(noteC.id)
        // 人为模拟正在清扫中的 deleting 态，验证并发编辑拒绝重新绑定
        await pool.query(`UPDATE attachments SET state = 'deleting' WHERE id = $1`, [uploaded.id])
        await assert.rejects(
          () => notesUc.createNote({ content: `尝试复活 deleting /api/attachments/${uploaded.id}` }),
          ConflictError,
        )
        // 恢复 ready 并把 orphaned_at 推回 8 天前
        await pool.query(
          `UPDATE attachments SET state = 'ready', orphaned_at = NOW() - INTERVAL '8 days' WHERE id = $1`,
          [uploaded.id],
        )
        // 同时将 broken.png 推回 2 天前，验证僵尸 failed 行一并被清扫
        await pool.query(
          `UPDATE attachments SET created_at = NOW() - INTERVAL '2 days' WHERE id = $1`,
          [failedAttId],
        )

        // 模拟 S3/磁盘删除异常：元数据必须保留并转 state = 'failed'
        const failedSweep = await attStore.sweepPgAttachments({
          now: Date.now(),
          removeBlob: async (row) => {
            if (row.id === uploaded.id) throw new Error('transient storage error')
          },
        })
        assert.equal(failedSweep.claimed, 2)
        assert.equal(failedSweep.deleted, 1) // 僵尸 failed 行已删
        assert.equal(failedSweep.failed, 1)
        assert.deepEqual(failedSweep.failedIds, [uploaded.id])
        const retryCandidate = await attStore.findAttachment(uploaded.id)
        assert.equal(retryCandidate?.state, 'failed')
        assert.equal(existsSync(attStore.attachmentPath(uploaded)), true)

        // 下次清扫重试成功：物理文件与元数据均被清除
        const retrySweep = await attStore.sweepPgAttachments({ now: Date.now() })
        assert.equal(retrySweep.claimed, 1)
        assert.equal(retrySweep.deleted, 1)
        assert.equal(retrySweep.failed, 0)
        assert.equal(await attStore.findAttachment(uploaded.id), null)
        assert.equal(existsSync(attStore.attachmentPath(uploaded)), false)

        // ------------------------------------------------------------------
        // 6. 只读一致性审计 auditPgAttachments()
        // ------------------------------------------------------------------
        const uploaded2 = await attStore.saveAttachmentStream({
          stream: streamFromBytes(PNG_BYTES),
          declaredBytes: PNG_BYTES.length,
          name: 'audit.png',
        })
        const auditNote = await notesUc.createNote({ content: `审计正常 /api/attachments/${uploaded2.id}` })
        const cleanAudit = await auditPgAttachments(uow, uow)
        assert.equal(cleanAudit.ok, true)
        assert.deepEqual(cleanAudit.missingInJoin, [])
        assert.deepEqual(cleanAudit.staleInJoin, [])
        assert.deepEqual(cleanAudit.danglingRefs, [])

        // 人为删除 note_attachments 行制造 missingInJoin
        await pool.query('DELETE FROM note_attachments WHERE note_id = $1 AND attachment_id = $2', [
          auditNote.id,
          uploaded2.id,
        ])
        const missingAudit = await auditPgAttachments(uow, uow)
        assert.equal(missingAudit.ok, false)
        assert.deepEqual(missingAudit.missingInJoin, [{ noteId: auditNote.id, attachmentId: uploaded2.id }])

        // 恢复并验证连接池零泄漏
        const stats = pool.stats()
        assert.equal(stats.totalCount, stats.idleCount, '连接池存在未归还连接')
        assert.equal(stats.waitingCount, 0)
      })
    })
  } finally {
    rmSync(uploadDir, { recursive: true, force: true })
  }
})

test('PG17 R2-B 加固：M1 S3 putObject 抛错时仍执行 best-effort deleteObject', async () => {
  const uploadDir = mkdtempSync(join(tmpdir(), 'pinfolio-pg-m1-test-'))
  const deletedKeys: string[] = []
  const fakeDb = {
    async query(sql: string) {
      if (sql.includes('SUM(bytes)')) return { rows: [{ n: 0 }], rowCount: 1 }
      if (sql.includes('INSERT INTO attachments')) return { rows: [{ id: 99 }], rowCount: 1 }
      return { rows: [], rowCount: 1 }
    },
  }
  const fakeUow = {
    async withTransaction<T>(fn: () => Promise<T>): Promise<T> {
      return fn()
    },
  }
  try {
    const store = new PgAttachmentsStore(fakeDb as any, fakeUow as any, {
      uploadDir,
      driver: 's3',
      prefix: 'att/',
      quotaBytes: () => 10 * 1024 * 1024,
      s3Client: {
        async putObject() {
          throw new Error('s3 timeout mid-upload')
        },
        async deleteObject(key: string) {
          deletedKeys.push(key)
        },
      },
    })
    await assert.rejects(
      () => store.saveAttachmentStream({
        stream: streamFromBytes(PNG_BYTES),
        declaredBytes: PNG_BYTES.length,
        name: 'timeout.png',
      }),
      /s3 timeout mid-upload/,
    )
    assert.deepEqual(deletedKeys, ['att/99.png'])
    assert.deepEqual(pgUploadInflightStats(), { active: 0, reservedBytes: 0 })
  } finally {
    rmSync(uploadDir, { recursive: true, force: true })
  }
})

test('PG17 R2-B 加固：M2 deleting 恢复与阶段 3 逐行隔离 + M3 object_key 路径穿越校验', async () => {
  const uploadDir = mkdtempSync(join(tmpdir(), 'pinfolio-pg-m23-test-'))
  const updatedStates: Array<{ id: number; state: string }> = []
  const queries: string[] = []
  const fakeDb = {
    async query(sql: string, params?: unknown[]) {
      queries.push(sql)
      if (sql.includes('FOR UPDATE OF a SKIP LOCKED')) {
        return {
          rows: [
            {
              id: 10,
              note_id: null,
              kind: 'file',
              mime: 'application/octet-stream',
              ext: 'bin',
              bytes: 10,
              name: 'traversal',
              storage: 'local',
              object_key: '../../evil',
              sha256: null,
              state: 'deleting',
              created_at: new Date(Date.now() - 48 * 3600_000).toISOString(),
              orphaned_at: null,
            },
            {
              id: 11,
              note_id: null,
              kind: 'file',
              mime: 'application/octet-stream',
              ext: 'bin',
              bytes: 10,
              name: 'fail-delete-sql',
              storage: 'local',
              object_key: '11.bin',
              sha256: null,
              state: 'deleting',
              created_at: new Date(Date.now() - 48 * 3600_000).toISOString(),
              orphaned_at: null,
            },
            {
              id: 12,
              note_id: null,
              kind: 'file',
              mime: 'application/octet-stream',
              ext: 'bin',
              bytes: 10,
              name: 'ok',
              storage: 'local',
              object_key: '12.bin',
              sha256: null,
              state: 'deleting',
              created_at: new Date(Date.now() - 48 * 3600_000).toISOString(),
              orphaned_at: null,
            },
          ],
          rowCount: 3,
        }
      }
      if (sql.includes("DELETE FROM attachments WHERE id = $1 AND state = 'deleting'")) {
        const id = Number(params?.[0])
        if (id === 11) throw new Error('simulated row delete error')
        return { rows: [], rowCount: 1 }
      }
      if (sql.includes("UPDATE attachments SET state = 'failed'")) {
        updatedStates.push({ id: Number(params?.[0]), state: 'failed' })
        return { rows: [], rowCount: 1 }
      }
      return { rows: [], rowCount: 1 }
    },
  }
  const fakeUow = {
    async withTransaction<T>(fn: () => Promise<T>): Promise<T> {
      return fn()
    },
  }
  try {
    const store = new PgAttachmentsStore(fakeDb as any, fakeUow as any, {
      uploadDir,
      driver: 'local',
    })
    const report = await store.sweepPgAttachments({ now: Date.now() })
    assert.ok(queries.some((q) => q.includes("a.state = 'deleting'")), '阶段 1 应包含 deleting 崩溃恢复')
    assert.equal(report.claimed, 3)
    assert.equal(report.deleted, 1)
    assert.equal(report.failed, 2)
    assert.deepEqual(report.failedIds, [10, 11])
    assert.deepEqual(updatedStates, [{ id: 10, state: 'failed' }])
  } finally {
    rmSync(uploadDir, { recursive: true, force: true })
  }
})
