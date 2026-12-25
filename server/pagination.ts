// 兼容门面：实现已收敛到 server/shared/domain/pagination.ts
export {
  DEFAULT_PAGE_LIMIT,
  MAX_PAGE_LIMIT,
  parsePageParams,
  paginationHeaders,
  toPageResult,
  type PageParams,
  type PageResult,
} from './shared/domain/pagination.js'
