import type { PageParams } from '../../../shared/domain/pagination.js'
import type {
  AssetDetailView,
  AssetFilter,
  AssetView,
  CreateFieldCommand,
  FieldDefView,
  NormalizedAssetPayload,
  TagRecord,
  TagSummary,
  UpdateFieldCommand,
  UpdateTagCommand,
} from './asset.js'
import type { ExpiringAssetCandidate } from './expiry.js'

/** 资产仓储端口 */
export interface AssetsRepository {
  findPage(filter: AssetFilter, page: PageParams): Promise<{ items: AssetView[]; total: number }>
  findDetailById(id: number): Promise<AssetDetailView | null>
  findRawForMerge(id: number): Promise<Record<string, unknown> | null>
  create(payload: NormalizedAssetPayload, tags: string[]): Promise<AssetView>
  update(id: number, payload: NormalizedAssetPayload, tags?: string[]): Promise<AssetView>
  remove(id: number): Promise<void>
}

/** 标签仓储端口 */
export interface TagsRepository {
  listSummaries(): Promise<TagSummary[]>
  /** 按范围统计各标签命中的便签数（key 为 tag id 字符串，缺失视为 0）。 */
  noteCounts(filter: { archived: boolean; scope: 'normal' | 'project_only' | 'all' }): Promise<Record<string, number>>
  existsByName(name: string): Promise<boolean>
  create(name: string, color: string): Promise<TagRecord>
  update(id: number, patch: UpdateTagCommand): Promise<TagRecord | undefined>
  remove(id: number): Promise<void>
}

/** 自定义字段仓储端口 */
export interface FieldsRepository {
  listAll(): Promise<FieldDefView[]>
  existsByKey(key: string): Promise<boolean>
  create(cmd: CreateFieldCommand): Promise<FieldDefView>
  update(id: number, patch: UpdateFieldCommand): Promise<FieldDefView | undefined>
  remove(id: number): Promise<void>
}

/** 到期统计只读仓储端口 */
export interface ExpiryStatsRepository {
  listExpiringCandidates(): Promise<ExpiringAssetCandidate[]>
}
