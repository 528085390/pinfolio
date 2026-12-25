import { BODY_CACHE_MAX, accountPrefix, folderPrefix, formatFolderEpoch } from '../domain/cache-keys.js'
import type { MailCachePort } from '../domain/repositories.js'
import type { BodyEntry, FolderInfo } from '../domain/types.js'

export const bodyCache = new Map<string, BodyEntry>()
export const folderCache = new Map<string, { at: number; folders: FolderInfo[] }>()

const accountEpochs = new Map<number, number>()
const folderEpochs = new Map<string, number>()

export function accountEpoch(accountId: number): number {
  return accountEpochs.get(accountId) ?? 0
}

export function folderEpoch(accountId: number, folder: string): string {
  return formatFolderEpoch(accountEpoch(accountId), folderEpochs.get(folderPrefix(accountId, folder)) ?? 0)
}

export function bumpFolderEpoch(accountId: number, folder: string): void {
  const k = folderPrefix(accountId, folder)
  folderEpochs.set(k, (folderEpochs.get(k) ?? 0) + 1)
}

export function bumpAccountEpoch(accountId: number): void {
  accountEpochs.set(accountId, accountEpoch(accountId) + 1)
}

export function clearFolderCaches(accountId: number, folder: string, uids?: number[]): void {
  const prefix = folderPrefix(accountId, folder)
  bumpFolderEpoch(accountId, folder)
  if (uids) {
    for (const uid of uids) bodyCache.delete(prefix + uid)
    return
  }
  for (const k of [...bodyCache.keys()]) if (k.startsWith(prefix)) bodyCache.delete(k)
}

export function clearAccountCaches(accountId: number): void {
  bumpAccountEpoch(accountId)
  const prefix = accountPrefix(accountId)
  for (const k of [...bodyCache.keys()]) if (k.startsWith(prefix)) bodyCache.delete(k)
  folderCache.delete(String(accountId))
}

export function pruneBodyCache(): void {
  while (bodyCache.size > BODY_CACHE_MAX) {
    const oldest = bodyCache.keys().next().value as string | undefined
    if (oldest === undefined) break
    bodyCache.delete(oldest)
  }
}

export class MemoryMailCacheAdapter implements MailCachePort {
  accountEpoch(accountId: number): number {
    return accountEpoch(accountId)
  }

  folderEpoch(accountId: number, folder: string): string {
    return folderEpoch(accountId, folder)
  }

  clearFolderCaches(accountId: number, folder: string, uids?: number[]): void {
    clearFolderCaches(accountId, folder, uids)
  }

  clearAccountCaches(accountId: number): void {
    clearAccountCaches(accountId)
  }
}
