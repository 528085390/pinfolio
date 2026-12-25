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

/** 便签上下文用例服务（零 Hono / SQLite / FS 依赖）。 */
export class NotesUseCases {
  constructor(private readonly repo: NotesRepository) {}

  listNotes(filter: NoteFilter, rawLimit?: string | null, rawOffset?: string | null): PageResult<NoteView> {
    const page = parsePageParams(rawLimit, rawOffset)
    const { items, total } = this.repo.findPage(filter, page)
    return toPageResult(items, total, page.offset)
  }

  getNote(id: number): NoteView {
    const note = this.repo.findById(id)
    if (!note) throw new NotFoundError(t('便签不存在'))
    return note
  }

  createNote(input: Record<string, unknown>): NoteView {
    const cmd = normalizeCreateNoteInput(input)
    return this.repo.create(cmd)
  }

  updateNote(id: number, input: Record<string, unknown>): NoteView {
    const existing = this.repo.findById(id)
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
