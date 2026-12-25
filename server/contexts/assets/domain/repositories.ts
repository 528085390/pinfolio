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
  findPage(filter: AssetFilter, page: PageParams): { items: AssetView[]; total: number }
  findDetailById(id: number): AssetDetailView | null
  findRawForMerge(id: number): Record<string, unknown> | null
  create(payload: NormalizedAssetPayload, tags: string[]): AssetView
  update(id: number, payload: NormalizedAssetPayload, tags?: string[]): AssetView
  remove(id: number): void
}

/** 标签仓储端口 */
export interface TagsRepository {
  listSummaries(): TagSummary[]
  existsByName(name: string): boolean
  create(name: string, color: string): TagRecord
  update(id: number, patch: UpdateTagCommand): TagRecord | undefined
  remove(id: number): void
}

/** 自定义字段仓储端口 */
export interface FieldsRepository {
  listAll(): FieldDefView[]
  existsByKey(key: string): boolean
  create(cmd: CreateFieldCommand): FieldDefView
  update(id: number, patch: UpdateFieldCommand): FieldDefView | undefined
  remove(id: number): void
}

/** 到期统计只读仓储端口 */
export interface ExpiryStatsRepository {
  listExpiringCandidates(): ExpiringAssetCandidate[]
}
