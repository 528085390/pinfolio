import { ConflictError, NotFoundError } from '../../../shared/domain/errors.js'
import { parsePageParams, toPageResult, type PageResult } from '../../../shared/domain/pagination.js'
import { t } from '../../../i18n.js'
import {
  normalizeAssetPayload,
  normalizeCreateFieldInput,
  normalizeCreateTagInput,
  normalizeUpdateFieldInput,
  normalizeUpdateTagInput,
  type AssetDetailView,
  type AssetFilter,
  type AssetView,
  type FieldDefView,
  type TagRecord,
  type TagSummary,
} from '../domain/asset.js'
import { summarizeExpiry, type ExpirySummary } from '../domain/expiry.js'
import type {
  AssetsRepository,
  ExpiryStatsRepository,
  FieldsRepository,
  TagsRepository,
} from '../domain/repositories.js'

/** 资产用例服务 */
export class AssetsUseCases {
  constructor(private readonly repo: AssetsRepository) {}

  listAssets(filter: AssetFilter, rawLimit?: string | null, rawOffset?: string | null): PageResult<AssetView> {
    const page = parsePageParams(rawLimit, rawOffset)
    const { items, total } = this.repo.findPage(filter, page)
    return toPageResult(items, total, page.offset)
  }

  getAssetDetail(id: number): AssetDetailView {
    const detail = this.repo.findDetailById(id)
    if (!detail) throw new NotFoundError(t('资产不存在'))
    return detail
  }

  createAsset(input: Record<string, unknown>): AssetView {
    const payload = normalizeAssetPayload(input)
    const tags = Array.isArray(input.tags) ? input.tags.map(String) : []
    return this.repo.create(payload, tags)
  }

  updateAsset(id: number, input: Record<string, unknown>): AssetView {
    const existing = this.repo.findRawForMerge(id)
    if (!existing) throw new NotFoundError(t('资产不存在'))
    const payload = normalizeAssetPayload({ ...existing, ...input })
    const tags = Array.isArray(input.tags) ? input.tags.map(String) : undefined
    return this.repo.update(id, payload, tags)
  }

  deleteAsset(id: number): void {
    this.repo.remove(id)
  }
}

/** 标签用例服务 */
export class TagsUseCases {
  constructor(private readonly repo: TagsRepository) {}

  listTags(): TagSummary[] {
    return this.repo.listSummaries()
  }

  createTag(input: Record<string, unknown>): TagRecord {
    const { name, color } = normalizeCreateTagInput(input)
    if (this.repo.existsByName(name)) throw new ConflictError(t('标签已存在'))
    return this.repo.create(name, color)
  }

  updateTag(id: number, input: Record<string, unknown>): { changed: boolean; tag?: TagRecord } {
    const patch = normalizeUpdateTagInput(input)
    if (patch.name === undefined && patch.color === undefined) return { changed: false }
    return { changed: true, tag: this.repo.update(id, patch) }
  }

  deleteTag(id: number): void {
    this.repo.remove(id)
  }
}

/** 自定义字段用例服务 */
export class FieldsUseCases {
  constructor(private readonly repo: FieldsRepository) {}

  listFields(): FieldDefView[] {
    return this.repo.listAll()
  }

  createField(input: Record<string, unknown>): FieldDefView {
    const cmd = normalizeCreateFieldInput(input)
    if (this.repo.existsByKey(cmd.key)) throw new ConflictError(t('key 已存在'))
    return this.repo.create(cmd)
  }

  updateField(id: number, input: Record<string, unknown>): { changed: boolean; field?: FieldDefView } {
    const patch = normalizeUpdateFieldInput(input)
    if (
      patch.label === undefined &&
      patch.type === undefined &&
      patch.options === undefined &&
      patch.sort === undefined
    ) {
      return { changed: false }
    }
    return { changed: true, field: this.repo.update(id, patch) }
  }

  deleteField(id: number): void {
    this.repo.remove(id)
  }
}

/** 到期统计用例服务 */
export class ExpiryStatsUseCases {
  constructor(private readonly repo: ExpiryStatsRepository) {}

  getSummary(now?: Date): ExpirySummary {
    return summarizeExpiry(this.repo.listExpiringCandidates(), { now })
  }
}
