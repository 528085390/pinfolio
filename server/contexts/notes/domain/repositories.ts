import type { PageParams } from '../../../shared/domain/pagination.js'
import type { CreateNoteCommand, NoteFilter, NoteView, UpdateNoteCommand } from './note.js'

/** 便签上下文仓储端口（Domain 层只定义契约，不感知 SQLite 与附件存储） */
export interface NotesRepository {
  findPage(filter: NoteFilter, page: PageParams): { items: NoteView[]; total: number }
  findById(id: number): NoteView | null
  create(cmd: CreateNoteCommand): NoteView
  update(id: number, patch: UpdateNoteCommand): NoteView
  /** 必须遵守 A1：先事务删便签行并解绑标 orphaned_at，再异步删真身。 */
  deleteWithAttachments(id: number): Promise<void>
}
