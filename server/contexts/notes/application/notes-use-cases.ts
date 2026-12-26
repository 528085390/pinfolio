import { NotFoundError } from '../../../shared/domain/errors.js'
import { parsePageParams, toPageResult, type PageResult } from '../../../shared/domain/pagination.js'
import { t } from '../../../i18n.js'
import {
  normalizeCreateNoteInput,
  normalizeUpdateNoteInput,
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
      patch.assetId === undefined
    ) {
      return existing
    }
    return this.repo.update(id, patch)
  }

  async deleteNote(id: number): Promise<void> {
    await this.repo.deleteWithAttachments(id)
  }
}
