import { ValidationError } from '../../../shared/domain/errors.js'
import { tagColor } from '../../../shared/domain/tag-color.js'
import { t } from '../../../i18n.js'

export const ASSET_STATUSES = ['active', 'idle', 'retired'] as const
export type AssetStatus = (typeof ASSET_STATUSES)[number]

export const FIELD_TYPES = ['text', 'number', 'date', 'url', 'select', 'bool'] as const
export type FieldType = (typeof FIELD_TYPES)[number]
export const FIELD_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_]*$/

export type TagSummary = {
  id: number
  name: string
  color: string
  notes: number
  assets: number
}

export type TagRecord = {
  id: number
  name: string
  color: string
}

export type FieldDefView = {
  id: number
  key: string
  label: string
  type: FieldType | string
  options: string[]
  sort: number
}

export type AssetView = {
  id: number
  name: string
  kind: string
  status: string
  location: string
  vendor: string
  serial: string
  price: number | null
  currency: string
  purchasedAt: string | null
  expiresAt: string | null
  url: string
  notes: string
  custom: Record<string, unknown>
  createdAt: string
  updatedAt: string
  tags: TagRecord[]
  noteCount: number
}

export type AssetDetailView = AssetView & {
  linkedNotes: unknown[]
}

export type AssetFilter = {
  q?: string
  kind?: string
  status?: string
  tag?: string
}

export type NormalizedAssetPayload = {
  name: string
  kind: string
  status: string
  location: string
  vendor: string
  serial: string
  price: number | null
  currency: string
  purchased_at: string | null
  expires_at: string | null
  url: string
  notes: string
  custom: string
}

export type CreateFieldCommand = {
  key: string
  label: string
  type: FieldType
  options: string[]
}

export type UpdateFieldCommand = {
  label?: string
  type?: string
  options?: string[]
  sort?: number
}

export type UpdateTagCommand = {
  name?: string
  color?: string
}

/** 规整并校验资产载荷：名称必填。 */
export function normalizeAssetPayload(input: Record<string, unknown>): NormalizedAssetPayload {
  const custom = input.custom && typeof input.custom === 'object' ? JSON.stringify(input.custom) : '{}'
  const payload: NormalizedAssetPayload = {
    name: String(input.name ?? '').trim(),
    kind: String(input.kind ?? 'device'),
    status: String(input.status ?? 'active'),
    location: String(input.location ?? '').trim(),
    vendor: String(input.vendor ?? '').trim(),
    serial: String(input.serial ?? '').trim(),
    price: input.price === '' || input.price === null || input.price === undefined ? null : Number(input.price),
    currency: String(input.currency ?? 'CNY'),
    purchased_at: input.purchasedAt ? String(input.purchasedAt).slice(0, 10) : null,
    expires_at: input.expiresAt ? String(input.expiresAt).slice(0, 10) : null,
    url: String(input.url ?? '').trim(),
    notes: String(input.notes ?? ''),
    custom,
  }
  if (!payload.name) {
    throw new ValidationError(t('资产名称不能为空'))
  }
  return payload
}

/** 规整标签名：去掉前导 `#` 与首尾空白。 */
export function normalizeTagName(raw: unknown): string {
  return String(raw ?? '').trim().replace(/^#/, '')
}

export function normalizeCreateTagInput(input: Record<string, unknown>): { name: string; color: string } {
  const name = normalizeTagName(input.name)
  if (!name) throw new ValidationError(t('标签名不能为空'))
  const color = String(input.color || tagColor(name))
  return { name, color }
}

export function normalizeUpdateTagInput(input: Record<string, unknown>): UpdateTagCommand {
  const patch: UpdateTagCommand = {}
  if (typeof input.name === 'string' && input.name.trim()) {
    patch.name = normalizeTagName(input.name)
  }
  if (typeof input.color === 'string' && input.color.trim()) {
    patch.color = input.color.trim()
  }
  return patch
}

export function normalizeCreateFieldInput(input: Record<string, unknown>): CreateFieldCommand {
  const key = String(input.key ?? '').trim()
  const label = String(input.label ?? '').trim()
  if (!key || !label) {
    throw new ValidationError(t('字段 key 和名称都不能为空'))
  }
  if (!FIELD_KEY_RE.test(key)) {
    throw new ValidationError(t('key 只能用字母开头，字母/数字/下划线'))
  }
  const type = FIELD_TYPES.includes(input.type as FieldType) ? (input.type as FieldType) : 'text'
  const options = Array.isArray(input.options) ? input.options.map(String) : []
  return { key, label, type, options }
}

export function normalizeUpdateFieldInput(input: Record<string, unknown>): UpdateFieldCommand {
  const patch: UpdateFieldCommand = {}
  if (typeof input.label === 'string' && input.label.trim()) patch.label = input.label.trim()
  if (typeof input.type === 'string') patch.type = input.type
  if (Array.isArray(input.options)) patch.options = input.options.map(String)
  if (typeof input.sort === 'number') patch.sort = input.sort
  return patch
}
