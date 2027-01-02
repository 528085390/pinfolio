import { ConflictError, NotFoundError, ValidationError } from '../../../shared/domain/errors.js'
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

  async listAssets(filter: AssetFilter, rawLimit?: string | null, rawOffset?: string | null): Promise<PageResult<AssetView>> {
    const page = parsePageParams(rawLimit, rawOffset)
    const { items, total } = await this.repo.findPage(filter, page)
    return toPageResult(items, total, page.offset)
  }

  async getAssetDetail(id: number): Promise<AssetDetailView> {
    const detail = await this.repo.findDetailById(id)
    if (!detail) throw new NotFoundError(t('资产不存在'))
    return detail
  }

  async createAsset(input: Record<string, unknown>): Promise<AssetView> {
    const payload = normalizeAssetPayload(input)
    const tags = Array.isArray(input.tags) ? input.tags.map(String) : []
    return this.repo.create(payload, tags)
  }

  async updateAsset(id: number, input: Record<string, unknown>): Promise<AssetView> {
    const existing = await this.repo.findRawForMerge(id)
    if (!existing) throw new NotFoundError(t('资产不存在'))
    const payload = normalizeAssetPayload({ ...existing, ...input })
    const tags = Array.isArray(input.tags) ? input.tags.map(String) : undefined
    return this.repo.update(id, payload, tags)
  }

  async deleteAsset(id: number): Promise<void> {
    await this.repo.remove(id)
  }
}

/** 标签用例服务 */
export class TagsUseCases {
  constructor(private readonly repo: TagsRepository) {}

  async listTags(): Promise<TagSummary[]> {
    return this.repo.listSummaries()
  }

  /** 当前列表范围（普通 / 项目资料 / 全部范围，未归档）内各标签的匹配条数；全局计数仍由 bootstrap 提供。 */
  async noteCounts(raw: Record<string, unknown>): Promise<{ scope: 'normal' | 'project_only' | 'all'; archived: boolean; counts: Record<string, number> }> {
    const scopeRaw = raw.scope === undefined || raw.scope === null || raw.scope === '' ? 'all' : String(raw.scope)
    if (scopeRaw !== 'normal' && scopeRaw !== 'project_only' && scopeRaw !== 'all') {
      throw new ValidationError('Invalid note scope filter', { code: 'invalid_scope', includeCode: true })
    }
    const archived = raw.archived === '1' || raw.archived === 'true' || raw.archived === 'true'
    return { scope: scopeRaw, archived, counts: await this.repo.noteCounts({ archived, scope: scopeRaw }) }
  }

  async createTag(input: Record<string, unknown>): Promise<TagRecord> {
    const { name, color } = normalizeCreateTagInput(input)
    if (await this.repo.existsByName(name)) throw new ConflictError(t('标签已存在'))
    return this.repo.create(name, color)
  }

  async updateTag(id: number, input: Record<string, unknown>): Promise<{ changed: boolean; tag?: TagRecord }> {
    const patch = normalizeUpdateTagInput(input)
    if (patch.name === undefined && patch.color === undefined) return { changed: false }
    return { changed: true, tag: await this.repo.update(id, patch) }
  }

  async deleteTag(id: number): Promise<void> {
    await this.repo.remove(id)
  }
}

/** 自定义字段用例服务 */
export class FieldsUseCases {
  constructor(private readonly repo: FieldsRepository) {}

  async listFields(): Promise<FieldDefView[]> {
    return this.repo.listAll()
  }

  async createField(input: Record<string, unknown>): Promise<FieldDefView> {
    const cmd = normalizeCreateFieldInput(input)
    if (await this.repo.existsByKey(cmd.key)) throw new ConflictError(t('key 已存在'))
    return this.repo.create(cmd)
  }

  async updateField(id: number, input: Record<string, unknown>): Promise<{ changed: boolean; field?: FieldDefView }> {
    const patch = normalizeUpdateFieldInput(input)
    if (
      patch.label === undefined &&
      patch.type === undefined &&
      patch.options === undefined &&
      patch.sort === undefined
    ) {
      return { changed: false }
    }
    return { changed: true, field: await this.repo.update(id, patch) }
  }

  async deleteField(id: number): Promise<void> {
    await this.repo.remove(id)
  }
}

/** 到期统计用例服务 */
export class ExpiryStatsUseCases {
  constructor(private readonly repo: ExpiryStatsRepository) {}

  async getSummary(now?: Date): Promise<ExpirySummary> {
    return summarizeExpiry(await this.repo.listExpiringCandidates(), { now })
  }
}
