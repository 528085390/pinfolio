import { isDomainError, NotFoundError } from '../../../shared/domain/errors.js'
import { parsePageParams, toPageResult, type PageResult } from '../../../shared/domain/pagination.js'
import { t } from '../../../i18n.js'
import {
  normalizeCreateNoteInput,
  normalizeUpdateNoteInput,
  parseBatchScopeInput,
  type BatchScopeItemResult,
  type BatchScopeResult,
  type NoteFilter,
  type NoteView,
} from '../domain/note.js'
import type { NotesRepository } from '../domain/repositories.js'

/** 便签上下文用例服务（零 Hono / SQLite / PG / FS 依赖）。 */
export class NotesUseCases {
  constructor(private readonly repo: NotesRepository) {}

  async listNotes(filter: NoteFilter, rawLimit?: string | null, rawOffset?: string | null): Promise<PageResult<NoteView>> {
    const page = parsePageParams(rawLimit, rawOffset)
    const { items, total } = await this.repo.findPage(filter, page)
    return toPageResult(items, total, page.offset)
  }

  async getNote(id: number): Promise<NoteView> {
    const note = await this.repo.findById(id)
    if (!note) throw new NotFoundError(t('便签不存在'))
    return note
  }

  async createNote(input: Record<string, unknown>): Promise<NoteView> {
    const cmd = normalizeCreateNoteInput(input)
    return this.repo.create(cmd)
  }

  async updateNote(id: number, input: Record<string, unknown>): Promise<NoteView> {
    const existing = await this.repo.findById(id)
    if (!existing) throw new NotFoundError(t('便签不存在'))
    const patch = normalizeUpdateNoteInput(input)
    if (
      patch.content === undefined &&
      patch.pinned === undefined &&
      patch.archived === undefined &&
      patch.done === undefined &&
      patch.scope === undefined &&
      patch.assetId === undefined
    ) {
      return existing
    }
    return this.repo.update(id, patch)
  }

  async batchUpdateScope(input: Record<string, unknown>): Promise<BatchScopeResult> {
    const { scope, items } = parseBatchScopeInput(input)
    const results: BatchScopeItemResult[] = []
    let succeeded = 0
    let failed = 0
    for (const item of items) {
      const existing = await this.repo.findById(item.id)
      if (!existing) {
        failed += 1
        results.push({ id: item.id, ok: false, code: 'not_found', error: t('便签不存在') })
        continue
      }
      if (item.version !== undefined && existing.version !== item.version) {
        failed += 1
        results.push({
          id: item.id,
          ok: false,
          code: 'conflict',
          error: 'Note changed. Reload before saving.',
          currentVersion: existing.version,
        })
        continue
      }
      try {
        const updated = await this.repo.update(item.id, {
          scope,
          ...(item.version !== undefined ? { version: item.version } : {}),
        })
        succeeded += 1
        results.push({
          id: item.id,
          ok: true,
          scope: updated.scope,
          previousScope: existing.scope,
          version: updated.version,
          projects: updated.projects,
        })
      } catch (err) {
        failed += 1
        if (isDomainError(err)) {
          const code =
            err.code === 'no_active_project' || err.code === 'note_archived' || err.code === 'conflict' || err.code === 'not_found'
              ? err.code
              : 'invalid'
          const latest = code === 'conflict' ? await this.repo.findById(item.id) : null
          results.push({
            id: item.id,
            ok: false,
            code,
            error: err.message,
            ...(latest ? { currentVersion: latest.version } : {}),
          })
        } else {
          throw err
        }
      }
    }
    return {
      scope,
      results,
      summary: { total: items.length, succeeded, failed },
    }
  }

  async deleteNote(id: number): Promise<void> {
    await this.repo.deleteWithAttachments(id)
  }
}
