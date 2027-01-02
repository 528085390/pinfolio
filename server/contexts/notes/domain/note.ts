import { ValidationError } from '../../../shared/domain/errors.js'
import { t } from '../../../i18n.js'

export const NOTE_SCOPES = ['normal', 'project_only'] as const
export type NoteScope = (typeof NOTE_SCOPES)[number]
export type NoteScopeFilter = NoteScope | 'all'

export type NoteTagView = { id: number; name: string; color: string }
export type NoteAssetRef = { id: number; name: string; kind: string }
export type NoteAttachmentRef = { id: number; kind: string; mime: string; name: string; bytes: number }
export type NoteProjectRef = { id: number; name: string; archived: boolean }

export type NoteView = {
  version: number
  id: number
  content: string
  pinned: boolean
  archived: boolean
  done: boolean
  scope: NoteScope
  projects: NoteProjectRef[]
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
  scope?: NoteScopeFilter
  assetId?: number | null
  projectId?: number | null
}

export type CreateNoteCommand = {
  content: string
  pinned: number
  archived: number
  done: number
  scope?: NoteScope
  assetId: number | null
}

export type UpdateNoteCommand = {
  version?: number
  content?: string
  pinned?: number
  archived?: number
  done?: number
  scope?: NoteScope
  assetId?: number | null
  /** 仅当用户/调用方在得知「待验收成果便签归档影响」后显式确认才可置为 true。 */
  archiveConfirmed?: boolean
}

export type BatchScopeItemInput = {
  id: number
  version?: number
}

export type BatchScopeItemResult =
  | {
      id: number
      ok: true
      scope: NoteScope
      previousScope: NoteScope
      version: number
      projects: NoteProjectRef[]
    }
  | {
      id: number
      ok: false
      code: 'not_found' | 'conflict' | 'no_active_project' | 'note_archived' | 'invalid'
      error: string
      currentVersion?: number
    }

export type BatchScopeResult = {
  scope: NoteScope
  results: BatchScopeItemResult[]
  summary: { total: number; succeeded: number; failed: number }
}

export function toBoolInt(v: unknown): number {
  return v === true || v === 1 || v === '1' ? 1 : 0
}

export function normalizeNoteScope(raw: unknown): NoteScope {
  if (raw === 'normal' || raw === 'project_only') return raw
  throw new ValidationError('Invalid note scope', { code: 'invalid_scope', includeCode: true })
}

export function normalizeNoteScopeFilter(raw: unknown): NoteScopeFilter | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (raw === 'normal' || raw === 'project_only' || raw === 'all') return raw
  throw new ValidationError('Invalid note scope filter', { code: 'invalid_scope', includeCode: true })
}

/** 校验并规整便签正文：空串抛 ValidationError（400）。 */
export function normalizeNoteContent(raw: unknown): string {
  const content = String(raw ?? '').trim()
  if (!content) throw new ValidationError(t('内容不能为空'))
  return content
}

export function normalizeCreateNoteInput(input: Record<string, unknown>): CreateNoteCommand {
  const scope = input.scope === undefined ? 'normal' : normalizeNoteScope(input.scope)
  if (scope === 'project_only') {
    throw new ValidationError(t('新建便签尚未关联活跃项目，不能直接设为项目资料'), {
      code: 'no_active_project',
      includeCode: true,
    })
  }
  return {
    content: normalizeNoteContent(input.content),
    pinned: toBoolInt(input.pinned),
    archived: toBoolInt(input.archived),
    done: toBoolInt(input.done),
    scope,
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
  if (input.scope !== undefined) patch.scope = normalizeNoteScope(input.scope)
  if (input.assetId !== undefined) patch.assetId = input.assetId ? Number(input.assetId) : null
  if (input.archiveConfirmed === true) patch.archiveConfirmed = true
  if (patch.scope === 'project_only' && patch.archived === 1) {
    throw new ValidationError(t('已归档便签不能设为项目资料'), {
      code: 'note_archived',
      includeCode: true,
    })
  }
  return patch
}

export function parseBatchScopeInput(input: unknown): {
  scope: NoteScope
  items: BatchScopeItemInput[]
} {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ValidationError('Expected JSON object', {
      code: 'invalid_items',
      includeCode: true,
    })
  }
  const body = input as Record<string, unknown>
  const scope = normalizeNoteScope(body.scope)
  if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 100) {
    throw new ValidationError('items must be an array of 1 to 100 entries', {
      code: 'invalid_items',
      includeCode: true,
    })
  }
  const seen = new Set<number>()
  const items: BatchScopeItemInput[] = []
  for (const raw of body.items) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ValidationError('Each batch item must be an object', {
        code: 'invalid_items',
        includeCode: true,
      })
    }
    const rec = raw as Record<string, unknown>
    const id = Number(rec.id)
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new ValidationError('Invalid note id in batch', {
        code: 'invalid_items',
        includeCode: true,
      })
    }
    if (seen.has(id)) {
      throw new ValidationError('Duplicate note id in batch', {
        code: 'duplicate_id',
        includeCode: true,
      })
    }
    seen.add(id)
    let version: number | undefined
    if (rec.version !== undefined) {
      if (typeof rec.version !== 'number' || !Number.isSafeInteger(rec.version) || rec.version < 1) {
        throw new ValidationError('Invalid note version in batch', {
          code: 'invalid_version',
          includeCode: true,
        })
      }
      version = rec.version
    }
    items.push({ id, ...(version !== undefined ? { version } : {}) })
  }
  return { scope, items }
}
