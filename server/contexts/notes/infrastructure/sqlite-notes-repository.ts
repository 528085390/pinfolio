import { ConflictError, NotFoundError, ValidationError } from '../../../shared/domain/errors.js'
import { db, all, get, nowIso, run, syncNoteTags, withTransaction } from '../../../db.js'
import { hydrateNotes, type NoteRow } from '../../../hydrate.js'
import type { PageParams } from '../../../shared/domain/pagination.js'
import { t } from '../../../i18n.js'
import type { CreateNoteCommand, NoteFilter, NoteView, UpdateNoteCommand } from '../domain/note.js'
import type { NotesRepository } from '../domain/repositories.js'
import { deleteNoteAndAttachments, syncNoteAttachmentsInTx } from './attachment-store-bridge.js'

/** SQLite 便签仓储适配器（事务边界覆盖正文、标签与多对多附件关联）。 */
export class SqliteNotesRepository implements NotesRepository {
  async findPage(filter: NoteFilter, page: PageParams): Promise<{ items: NoteView[]; total: number }> {
    const where: string[] = []
    const params: any[] = []
    const archived = filter.archived ?? '0'
    if (archived !== 'all') {
      where.push('n.archived = ?')
      params.push(archived === '1' ? 1 : 0)
    }
    // scope 仅在未归档列表默认收起 project_only；显式传 scope 或查看归档/全部时按显式口径返回。
    const effectiveScope = filter.scope ?? (archived === '0' ? 'normal' : 'all')
    if (effectiveScope !== 'all') {
      where.push('n.scope = ?')
      params.push(effectiveScope)
    }
    if (filter.pinned === '1') where.push('n.pinned = 1')
    if (filter.done === '1') where.push('n.done = 1')
    if (filter.done === '0') where.push('n.done = 0')
    if (filter.q) {
      where.push('n.content LIKE ?')
      params.push('%' + filter.q + '%')
    }
    if (filter.tag) {
      where.push('n.id IN (SELECT nt.note_id FROM note_tags nt JOIN tags t ON t.id = nt.tag_id WHERE t.name = ?)')
      params.push(filter.tag)
    }
    if (filter.assetId !== undefined && filter.assetId !== null && Number.isFinite(filter.assetId)) {
      where.push('n.asset_id = ?')
      params.push(filter.assetId)
    }
    if (filter.projectId !== undefined && filter.projectId !== null && Number.isSafeInteger(filter.projectId) && filter.projectId > 0) {
      where.push("CAST(n.id AS TEXT) IN (SELECT pl.resource_id FROM project_links pl WHERE pl.kind = 'note' AND pl.project_id = ?)")
      params.push(filter.projectId)
    }
    const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : ''
    const total = Number(get<{ n: number }>('SELECT COUNT(*) AS n FROM notes n' + whereSql, ...params)?.n ?? 0)
    const sql = 'SELECT * FROM notes n' + whereSql +
      ' ORDER BY n.pinned DESC, n.done ASC, n.created_at DESC, n.id DESC LIMIT ? OFFSET ?'
    const rows = all<NoteRow>(sql, ...params, page.limit, page.offset)
    return { items: hydrateNotes(rows) as NoteView[], total }
  }

  async findById(id: number): Promise<NoteView | null> {
    const row = get<NoteRow>('SELECT * FROM notes WHERE id = ?', id)
    if (!row) return null
    return hydrateNotes([row])[0] as NoteView
  }

  async create(cmd: CreateNoteCommand): Promise<NoteView> {
    return this.createSync(cmd)
  }

  createSync(cmd: CreateNoteCommand, bindAttachments = true): NoteView {
    const now = nowIso()
    const insert = () => {
      const { id } = run(
        'INSERT INTO notes (content, pinned, archived, done, scope, asset_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        cmd.content, cmd.pinned, cmd.archived, cmd.done, cmd.scope ?? 'normal', cmd.assetId, now, now,
      )
      syncNoteTags(id, cmd.content)
      // 正文里的图片/文件引用现在有主了（先传后存便签时，note_id 与关联表在此补齐）
      if (bindAttachments) syncNoteAttachmentsInTx(id, cmd.content)
      return id
    }
    // 续费等组合用例由外层事务统一提交或回滚。
    const id = db.isTransaction ? insert() : withTransaction(insert)
    return hydrateNotes(all<NoteRow>('SELECT * FROM notes WHERE id = ?', id))[0] as NoteView
  }

  async update(id: number, patch: UpdateNoteCommand): Promise<NoteView> {
    return this.updateSync(id, patch)
  }

  updateSync(id: number, patch: UpdateNoteCommand): NoteView {
    const sets: string[] = []
    const params: any[] = []
    if (patch.content !== undefined) { sets.push('content = ?'); params.push(patch.content) }
    if (patch.pinned !== undefined) { sets.push('pinned = ?'); params.push(patch.pinned) }
    if (patch.archived !== undefined) { sets.push('archived = ?'); params.push(patch.archived) }
    if (patch.done !== undefined) { sets.push('done = ?'); params.push(patch.done) }
    if (patch.scope !== undefined) { sets.push('scope = ?'); params.push(patch.scope) }
    if (patch.assetId !== undefined) { sets.push('asset_id = ?'); params.push(patch.assetId) }
    sets.push('updated_at = ?')
    params.push(nowIso(), id)
    const update = () => {
      if (patch.archived === 1 && !patch.archiveConfirmed) {
        // 待验收成果便签归档前必须显式确认影响：归档不会删除便签，也不会解除任务关联。
        const blocking = all<{ id: number }>(
          "SELECT id FROM tasks WHERE result_note_id = ? AND status = 'in_review' ORDER BY id",
          id,
        )
        if (blocking.length > 0) {
          throw new ConflictError(
            t('该便签是待验收任务 {ids} 的成果便签，归档前请先验收或退回；如仍要归档，请明确确认（归档不会删除便签，也不会解除任务关联）。', {
              ids: blocking.map((r) => '#' + r.id).join(', '),
            }),
            { code: 'result_note_in_review', includeCode: true, details: { tasks: blocking.map((r) => ({ id: r.id })) } },
          )
        }
      }
      if (patch.scope === 'project_only') {
        const cur = get<{ archived: number; version: number }>('SELECT archived, version FROM notes WHERE id = ?', id)
        if (!cur) throw new ConflictError('Note changed. Reload before saving.')
        if (patch.version !== undefined && cur.version !== patch.version) {
          throw new ConflictError('Note changed. Reload before saving.', {
            code: 'conflict',
            details: { currentVersion: cur.version },
            includeCode: true,
          })
        }
        if (cur.archived || patch.archived === 1) {
          throw new ValidationError(t('已归档便签不能设为项目资料'), {
            code: 'note_archived',
            includeCode: true,
          })
        }
        const activeCount = Number(
          get<{ n: number }>(
            `SELECT COUNT(*) AS n
             FROM project_links pl
             JOIN projects p ON p.id = pl.project_id
             WHERE pl.kind = 'note' AND pl.resource_id = ? AND p.archived = 0`,
            String(id),
          )?.n ?? 0,
        )
        if (activeCount < 1) {
          throw new ValidationError(t('请先将此便签关联到至少一个活跃项目，再收纳为项目资料'), {
            code: 'no_active_project',
            includeCode: true,
          })
        }
      }
      if (patch.version !== undefined) params.push(patch.version)
      const condition = patch.version === undefined ? '' : ' AND version = ?'
      const result = run('UPDATE notes SET ' + sets.join(', ') + ' WHERE id = ?' + condition, ...params)
      if (!result.changes) throw new ConflictError('Note changed. Reload before saving.', { code: 'conflict', includeCode: true })
      const row = get<NoteRow>('SELECT * FROM notes WHERE id = ?', id)!
      if (patch.content !== undefined) {
        syncNoteTags(id, row.content)
        // 正文删掉的附件解绑（7 天后清扫），新贴进来的附件绑上
        syncNoteAttachmentsInTx(id, row.content)
      }
    }
    if (db.isTransaction) update()
    else withTransaction(update)
    const row = get<NoteRow>('SELECT * FROM notes WHERE id = ?', id)!
    return hydrateNotes([row])[0] as NoteView
  }

  async deleteWithAttachments(id: number, guard?: { version: number; requireArchived: boolean }): Promise<void> {
    // A1：先事务删便签行 + 解绑标 orphaned_at = now，再异步删真身；guard 在删除事务内复核状态与版本。
    await deleteNoteAndAttachments(id, guard ? () => {
      const cur = get<{ version: number; archived: number }>('SELECT version, archived FROM notes WHERE id = ?', id)
      if (!cur) throw new NotFoundError(t('便签不存在'), { code: 'not_found', includeCode: true })
      if (guard.requireArchived && !cur.archived) {
        throw new ConflictError(t('只能永久删除已归档便签，请刷新后核对当前状态。'), { code: 'note_not_archived', includeCode: true })
      }
      if (cur.version !== guard.version) {
        throw new ConflictError('Note changed. Reload before saving.', { code: 'conflict', includeCode: true, details: { currentVersion: cur.version } })
      }
    } : undefined)
  }
}
