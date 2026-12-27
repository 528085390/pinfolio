import { ValidationError } from '../../../shared/domain/errors.js'
import { t } from '../../../i18n.js'

export type NoteTagView = { id: number; name: string; color: string }
export type NoteAssetRef = { id: number; name: string; kind: string }
export type NoteAttachmentRef = { id: number; kind: string; mime: string; name: string; bytes: number }

export type NoteView = {
  version: number
  id: number
  content: string
  pinned: boolean
  archived: boolean
  done: boolean
  assetId: number | null
  createdAt: string
  updatedAt: string
  tags: NoteTagView[]
  asset: NoteAssetRef | null
  attachments: NoteAttachmentRef[]
}

export type NoteFilter = {
  q?: string
  tag?: string
  pinned?: string
  archived?: string
  done?: string
  assetId?: number | null
}

export type CreateNoteCommand = {
  content: string
  pinned: number
  archived: number
  done: number
  assetId: number | null
}

export type UpdateNoteCommand = {
  version?: number
  content?: string
  pinned?: number
  archived?: number
  done?: number
  assetId?: number | null
}

export function toBoolInt(v: unknown): number {
  return v === true || v === 1 || v === '1' ? 1 : 0
}

/** 校验并规整便签正文：空串抛 ValidationError（400）。 */
export function normalizeNoteContent(raw: unknown): string {
  const content = String(raw ?? '').trim()
  if (!content) throw new ValidationError(t('内容不能为空'))
  return content
}

export function normalizeCreateNoteInput(input: Record<string, unknown>): CreateNoteCommand {
  return {
    content: normalizeNoteContent(input.content),
    pinned: toBoolInt(input.pinned),
    archived: toBoolInt(input.archived),
    done: toBoolInt(input.done),
    assetId: input.assetId ? Number(input.assetId) : null,
  }
}

export function normalizeUpdateNoteInput(input: Record<string, unknown>): UpdateNoteCommand {
  const patch: UpdateNoteCommand = {}
  if (input.version !== undefined) {
    if (typeof input.version !== 'number' || !Number.isSafeInteger(input.version) || input.version < 1) {
      throw new ValidationError('Invalid note version')
    }
    patch.version = input.version
  }
  if (typeof input.content === 'string') patch.content = normalizeNoteContent(input.content)
  if (input.pinned !== undefined) patch.pinned = toBoolInt(input.pinned)
  if (input.archived !== undefined) patch.archived = toBoolInt(input.archived)
  if (input.done !== undefined) patch.done = toBoolInt(input.done)
  if (input.assetId !== undefined) patch.assetId = input.assetId ? Number(input.assetId) : null
  return patch
}
