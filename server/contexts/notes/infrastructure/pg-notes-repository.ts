import { ConflictError, NotFoundError, ValidationError } from '../../../shared/domain/errors.js'
import type { PageParams } from '../../../shared/domain/pagination.js'
import type { QueryExecutor, UnitOfWork } from '../../../shared/domain/unit-of-work.js'
import { t } from '../../../i18n.js'
import type {
  CreateNoteCommand,
  NoteAssetRef,
  NoteAttachmentRef,
  NoteFilter,
  NoteProjectRef,
  NoteScope,
  NoteTagView,
  NoteView,
  UpdateNoteCommand,
} from '../domain/note.js'
import type { NotesRepository } from '../domain/repositories.js'
import { extractTags, tagColor } from '../domain/tags.js'
import {
  syncNoteAttachmentsPgInTx,
  unbindNoteAttachmentsPgInTx,
} from './pg-attachments-store.js'

type RawNoteRow = {
  version: number
  id: string | number
  content: string
  pinned: boolean
  archived: boolean
  done: boolean
  scope?: string
  asset_id: string | number | null
  created_at: Date | string
  updated_at: Date | string
}

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString()
  return String(value)
}

function toBool(value: number | undefined): boolean {
  return value === 1
}

/**
 * PostgreSQL 17 便签仓储适配器。
 * - 所有 SQL 均通过注入的 QueryExecutor（PgUnitOfWork）执行，跨表写入经 UnitOfWork.withTransaction 原子提交；
 * - 附件水合以 note_attachments 为唯一引用真源（过滤 state = 'ready'），不依赖旧 attachments.note_id；
 * - 便签删除仅解绑 note_attachments，无剩余引用的附件置 orphaned_at 进入 7 天宽限期，绝不立即删真身。
 */
export class PgNotesRepository implements NotesRepository {
  constructor(
    private readonly db: QueryExecutor,
    private readonly uow: UnitOfWork,
  ) {}

  private async hydrate(rows: readonly RawNoteRow[]): Promise<NoteView[]> {
    if (rows.length === 0) return []
    const noteIds = rows.map((r) => Number(r.id))
    const assetIds = [
      ...new Set(
        rows
          .map((r) => (r.asset_id === null || r.asset_id === undefined ? null : Number(r.asset_id)))
          .filter((x): x is number => x !== null && Number.isFinite(x)),
      ),
    ]

    // 顺序执行查询：在 PgUnitOfWork 事务内 hydrate 共享同一 pg.Client，避免并发 client.query() 触发 pg@9 废弃告警
    const tagRes = await this.db.query<{
      note_id: string | number
      id: string | number
      name: string
      color: string
    }>(
      `SELECT nt.note_id, t.id, t.name, t.color
       FROM note_tags nt
       JOIN tags t ON t.id = nt.tag_id
       WHERE nt.note_id = ANY($1::bigint[])
       ORDER BY t.id ASC`,
      [noteIds],
    )
    const assetRes = assetIds.length > 0
      ? await this.db.query<{ id: string | number; name: string; kind: string }>(
          'SELECT id, name, kind FROM assets WHERE id = ANY($1::bigint[])',
          [assetIds],
        )
      : { rows: [] as Array<{ id: string | number; name: string; kind: string }> }
    // 唯一引用真源：note_attachments JOIN attachments（严格过滤 state = 'ready'）
    const attRes = await this.db.query<{
      note_id: string | number
      id: string | number
      kind: string
      mime: string
      name: string
      bytes: string | number
    }>(
      `SELECT na.note_id, a.id, a.kind, a.mime, a.name, a.bytes
       FROM note_attachments na
       JOIN attachments a ON a.id = na.attachment_id
       WHERE na.note_id = ANY($1::bigint[])
         AND a.state = 'ready'
       ORDER BY a.id ASC`,
      [noteIds],
    )

    const strIds = noteIds.map(String)
    const projRes = await this.db.query<{
      resource_id: string
      id: string | number
      name: string
      archived: boolean
    }>(
      `SELECT pl.resource_id, p.id, p.name, p.archived
       FROM project_links pl
       JOIN projects p ON p.id = pl.project_id
       WHERE pl.kind = 'note' AND pl.resource_id = ANY($1::text[])
       ORDER BY p.id ASC`,
      [strIds],
    )

    const tagsByNote = new Map<number, NoteTagView[]>()
    for (const t of tagRes.rows) {
      const nid = Number(t.note_id)
      const arr = tagsByNote.get(nid) ?? []
      arr.push({ id: Number(t.id), name: String(t.name), color: String(t.color) })
      tagsByNote.set(nid, arr)
    }

    const assetMap = new Map<number, NoteAssetRef>()
    for (const a of assetRes.rows) {
      const aid = Number(a.id)
      assetMap.set(aid, { id: aid, name: String(a.name), kind: String(a.kind) })
    }

    const attByNote = new Map<number, NoteAttachmentRef[]>()
    for (const a of attRes.rows) {
      const nid = Number(a.note_id)
      const arr = attByNote.get(nid) ?? []
      arr.push({
        id: Number(a.id),
        kind: String(a.kind),
        mime: String(a.mime),
        name: String(a.name ?? ''),
        bytes: Number(a.bytes),
      })
      attByNote.set(nid, arr)
    }

    const projByNote = new Map<number, NoteProjectRef[]>()
    for (const p of projRes.rows) {
      const nid = Number(p.resource_id)
      const arr = projByNote.get(nid) ?? []
      arr.push({
        id: Number(p.id),
        name: String(p.name),
        archived: Boolean(p.archived),
      })
      projByNote.set(nid, arr)
    }

    return rows.map((r) => {
      const id = Number(r.id)
      const assetId = r.asset_id === null || r.asset_id === undefined ? null : Number(r.asset_id)
      const scope: NoteScope = r.scope === 'project_only' ? 'project_only' : 'normal'
      return {
        id,
        content: String(r.content),
        version: r.version,
        pinned: Boolean(r.pinned),
        archived: Boolean(r.archived),
        done: Boolean(r.done),
        scope,
        projects: projByNote.get(id) ?? [],
        assetId,
        createdAt: toIso(r.created_at),
        updatedAt: toIso(r.updated_at),
        tags: tagsByNote.get(id) ?? [],
        asset: assetId !== null ? (assetMap.get(assetId) ?? null) : null,
        attachments: attByNote.get(id) ?? [],
      }
    })
  }

  private async syncTagsInTx(noteId: number, content: string): Promise<void> {
    const names = extractTags(content)
    await this.db.query('DELETE FROM note_tags WHERE note_id = $1', [noteId])
    if (names.length === 0) return

    for (const name of names) {
      await this.db.query(
        `INSERT INTO tags (name, color)
         VALUES ($1, $2)
         ON CONFLICT (name) DO NOTHING`,
        [name, tagColor(name)],
      )
    }

    const tagRes = await this.db.query<{ id: string | number }>(
      'SELECT id FROM tags WHERE name = ANY($1::text[])',
      [names],
    )
    for (const row of tagRes.rows) {
      await this.db.query(
        `INSERT INTO note_tags (note_id, tag_id)
         VALUES ($1, $2)
         ON CONFLICT (note_id, tag_id) DO NOTHING`,
        [noteId, Number(row.id)],
      )
    }
  }

  async findPage(filter: NoteFilter, page: PageParams): Promise<{ items: NoteView[]; total: number }> {
    const where: string[] = []
    const params: unknown[] = []
    const push = (val: unknown): string => {
      params.push(val)
      return `$${params.length}`
    }

    const archived = filter.archived ?? '0'
    if (archived !== 'all') {
      where.push(`n.archived = ${push(archived === '1')}`)
    }
    const effectiveScope = filter.scope ?? (archived === '0' ? 'normal' : 'all')
    if (effectiveScope !== 'all') {
      where.push(`n.scope = ${push(effectiveScope)}`)
    }
    if (filter.pinned === '1') where.push('n.pinned = TRUE')
    if (filter.done === '1') where.push('n.done = TRUE')
    if (filter.done === '0') where.push('n.done = FALSE')
    if (filter.q) {
      where.push(`n.content ILIKE ${push(`%${filter.q}%`)}`)
    }
    if (filter.tag) {
      where.push(
        `EXISTS (SELECT 1 FROM note_tags nt JOIN tags t ON t.id = nt.tag_id WHERE nt.note_id = n.id AND t.name = ${push(filter.tag)})`,
      )
    }
    if (filter.assetId !== undefined && filter.assetId !== null && Number.isFinite(filter.assetId)) {
      where.push(`n.asset_id = ${push(filter.assetId)}`)
    }
    if (filter.projectId !== undefined && filter.projectId !== null && Number.isSafeInteger(filter.projectId) && filter.projectId > 0) {
      where.push(
        `EXISTS (SELECT 1 FROM project_links pl WHERE pl.kind = 'note' AND pl.project_id = ${push(filter.projectId)} AND pl.resource_id = n.id::text)`,
      )
    }

    const whereSql = where.length > 0 ? ' WHERE ' + where.join(' AND ') : ''
    const countRes = await this.db.query<{ n: string | number }>(
      `SELECT COUNT(*) AS n FROM notes n${whereSql}`,
      params,
    )
    const total = Number(countRes.rows[0]?.n ?? 0)

    const limitPh = push(page.limit)
    const offsetPh = push(page.offset)
    const rowsRes = await this.db.query<RawNoteRow>(
      `SELECT id, content, pinned, archived, done, scope, asset_id, created_at, updated_at, version
       FROM notes n${whereSql}
       ORDER BY n.pinned DESC, n.done ASC, n.created_at DESC, n.id DESC
       LIMIT ${limitPh} OFFSET ${offsetPh}`,
      params,
    )
    return { items: await this.hydrate(rowsRes.rows), total }
  }

  async findById(id: number): Promise<NoteView | null> {
    const res = await this.db.query<RawNoteRow>(
      `SELECT id, content, pinned, archived, done, scope, asset_id, created_at, updated_at, version
       FROM notes
       WHERE id = $1`,
      [id],
    )
    if (res.rows.length === 0) return null
    return (await this.hydrate(res.rows))[0]
  }

  async create(cmd: CreateNoteCommand, bindAttachments = true): Promise<NoteView> {
    return this.uow.withTransaction(async () => {
      const now = new Date().toISOString()
      const res = await this.db.query<RawNoteRow>(
        `INSERT INTO notes (content, pinned, archived, done, scope, asset_id, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
         RETURNING id, content, pinned, archived, done, scope, asset_id, created_at, updated_at, version`,
        [
          cmd.content,
          toBool(cmd.pinned),
          toBool(cmd.archived),
          toBool(cmd.done),
          cmd.scope ?? 'normal',
          cmd.assetId,
          now,
        ],
      )
      const row = res.rows[0]
      const id = Number(row.id)
      await this.syncTagsInTx(id, cmd.content)
      if (bindAttachments) await syncNoteAttachmentsPgInTx(this.db, id, cmd.content, now)
      return (await this.hydrate([row]))[0]
    })
  }

  async update(id: number, patch: UpdateNoteCommand): Promise<NoteView> {
    return this.uow.withTransaction(async () => {
      if (patch.archived === 1 && !patch.archiveConfirmed) {
        // 待验收成果便签归档前必须显式确认影响：归档不会删除便签，也不会解除任务关联。
        const blocking = await this.db.query<{ id: string | number }>(
          "SELECT id FROM tasks WHERE result_note_id = $1 AND status = 'in_review' ORDER BY id",
          [id],
        )
        if (blocking.rows.length > 0) {
          throw new ConflictError(
            t('该便签是待验收任务 {ids} 的成果便签，归档前请先验收或退回；如仍要归档，请明确确认（归档不会删除便签，也不会解除任务关联）。', {
              ids: blocking.rows.map((r) => '#' + r.id).join(', '),
            }),
            { code: 'result_note_in_review', includeCode: true, details: { tasks: blocking.rows.map((r) => ({ id: Number(r.id) })) } },
          )
        }
      }
      if (patch.scope === 'project_only') {
        const curRes = await this.db.query<{ archived: boolean; version: number }>(
          'SELECT archived, version FROM notes WHERE id = $1 FOR UPDATE',
          [id],
        )
        const cur = curRes.rows[0]
        if (!cur) throw new ConflictError('Note changed. Reload before saving.')
        if (patch.version !== undefined && Number(cur.version) !== patch.version) {
          throw new ConflictError('Note changed. Reload before saving.', {
            code: 'conflict',
            details: { currentVersion: Number(cur.version) },
            includeCode: true,
          })
        }
        if (cur.archived || patch.archived === 1) {
          throw new ValidationError(t('已归档便签不能设为项目资料'), {
            code: 'note_archived',
            includeCode: true,
          })
        }
        const cntRes = await this.db.query<{ n: string | number }>(
          `SELECT COUNT(*) AS n
           FROM project_links pl
           JOIN projects p ON p.id = pl.project_id
           WHERE pl.kind = 'note' AND pl.resource_id = $1 AND NOT p.archived`,
          [String(id)],
        )
        if (Number(cntRes.rows[0]?.n ?? 0) < 1) {
          throw new ValidationError(t('请先将此便签关联到至少一个活跃项目，再收纳为项目资料'), {
            code: 'no_active_project',
            includeCode: true,
          })
        }
      }
      const sets: string[] = []
      const params: unknown[] = []
      const push = (val: unknown): string => {
        params.push(val)
        return `$${params.length}`
      }
      if (patch.content !== undefined) sets.push(`content = ${push(patch.content)}`)
      if (patch.pinned !== undefined) sets.push(`pinned = ${push(toBool(patch.pinned))}`)
      if (patch.archived !== undefined) sets.push(`archived = ${push(toBool(patch.archived))}`)
      if (patch.done !== undefined) sets.push(`done = ${push(toBool(patch.done))}`)
      if (patch.scope !== undefined) sets.push(`scope = ${push(patch.scope)}`)
      if (patch.assetId !== undefined) sets.push(`asset_id = ${push(patch.assetId)}`)
      const now = new Date().toISOString()
      sets.push(`updated_at = ${push(now)}`)
      const idPh = push(id)

      const res = await this.db.query<RawNoteRow>(
        `UPDATE notes
         SET ${sets.join(', ')}
         WHERE id = ${idPh}${patch.version === undefined ? '' : ` AND version = ${push(patch.version)}`}
         RETURNING id, content, pinned, archived, done, scope, asset_id, created_at, updated_at, version`,
        params,
      )
      const row = res.rows[0]
      if (!row) throw new ConflictError('Note changed. Reload before saving.', { code: 'conflict', includeCode: true })
      if (patch.content !== undefined) {
        await this.syncTagsInTx(id, String(row.content))
        await syncNoteAttachmentsPgInTx(this.db, id, String(row.content), now)
      }
      return (await this.hydrate([row]))[0]
    })
  }

  async batchUpdate(ids: number[], patch: { pinned?: boolean; archived?: boolean; done?: boolean }): Promise<number> {
    const cleanIds = [...new Set(ids.filter((id) => Number.isSafeInteger(id) && id > 0))]
    if (cleanIds.length === 0) return 0
    return this.uow.withTransaction(async () => {
      const sets: string[] = []
      const params: unknown[] = []
      const push = (val: unknown): string => {
        params.push(val)
        return `$${params.length}`
      }
      if (patch.pinned !== undefined) sets.push(`pinned = ${push(patch.pinned)}`)
      if (patch.archived !== undefined) sets.push(`archived = ${push(patch.archived)}`)
      if (patch.done !== undefined) sets.push(`done = ${push(patch.done)}`)
      if (sets.length === 0) return 0
      sets.push(`updated_at = ${push(new Date().toISOString())}`)
      const idsPh = push(cleanIds)
      const res = await this.db.query(
        `UPDATE notes SET ${sets.join(', ')} WHERE id = ANY(${idsPh}::bigint[])`,
        params,
      )
      return res.rowCount ?? 0
    })
  }

  async deleteWithAttachments(id: number, guard?: { version: number; requireArchived: boolean }): Promise<void> {
    await this.uow.withTransaction(async () => {
      if (guard) {
        const curRes = await this.db.query<{ version: number; archived: boolean }>(
          'SELECT version, archived FROM notes WHERE id = $1 FOR UPDATE',
          [id],
        )
        const cur = curRes.rows[0]
        if (!cur) throw new NotFoundError(t('便签不存在'), { code: 'not_found', includeCode: true })
        if (guard.requireArchived && !cur.archived) {
          throw new ConflictError(t('只能永久删除已归档便签，请刷新后核对当前状态。'), { code: 'note_not_archived', includeCode: true })
        }
        if (Number(cur.version) !== guard.version) {
          throw new ConflictError('Note changed. Reload before saving.', { code: 'conflict', includeCode: true, details: { currentVersion: Number(cur.version) } })
        }
      }
      const now = new Date().toISOString()
      await unbindNoteAttachmentsPgInTx(this.db, id, now)
      await this.db.query('DELETE FROM notes WHERE id = $1', [id])
    })
  }
}
