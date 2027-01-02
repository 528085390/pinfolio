import type { PageParams } from '../../../shared/domain/pagination.js'
import type { CreateNoteCommand, NoteFilter, NoteView, UpdateNoteCommand } from './note.js'

/** 便签上下文仓储端口（Domain 层只定义契约，不感知 SQLite / PostgreSQL 与附件存储） */
export interface NotesRepository {
  findPage(filter: NoteFilter, page: PageParams): Promise<{ items: NoteView[]; total: number }>
  findById(id: number): Promise<NoteView | null>
  create(cmd: CreateNoteCommand): Promise<NoteView>
  update(id: number, patch: UpdateNoteCommand): Promise<NoteView>
  /**
   * 必须遵守 A1：先事务删便签行并解绑标 orphaned_at，再异步删真身（PG 侧进入 7 天宽限期）。
   * 传入 guard 时在删除事务内再次核对归档状态与版本，状态不符直接拒绝。
   */
  deleteWithAttachments(id: number, guard?: { version: number; requireArchived: boolean }): Promise<void>
}
