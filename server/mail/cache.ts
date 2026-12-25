export { BODY_CACHE_MAX, BODY_TTL, FOLDER_TTL, bodyKey } from '../contexts/mail/domain/cache-keys.js'
export type { BodyEntry } from '../contexts/mail/domain/types.js'
export {
  accountEpoch,
  bodyCache,
  bumpAccountEpoch,
  bumpFolderEpoch,
  clearAccountCaches,
  clearFolderCaches,
  folderCache,
  folderEpoch,
  pruneBodyCache,
} from '../contexts/mail/infrastructure/memory-mail-cache.js'
