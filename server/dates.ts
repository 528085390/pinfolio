// 兼容门面：实现已收敛到 server/contexts/assets/domain/expiry.ts
export {
  EXPIRING_PREVIEW_LIMIT,
  EXPIRING_SOON_DAYS,
  classifyExpiry,
  daysLeft,
  summarizeExpiry,
  type ExpiringAssetCandidate,
  type ExpiringAssetEntry,
  type ExpiryStatus,
  type ExpirySummary,
} from './contexts/assets/domain/expiry.js'
