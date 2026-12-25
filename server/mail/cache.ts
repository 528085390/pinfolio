// 邮件的内存缓存（2026-11-12 起列表改走本地库，这里只剩正文与文件夹两样）。
// 正文命中内存就不回源；没命中再读库；库里也没有才打 IMAP（见 client.ts 的 getMessage）。
import type { FolderInfo, MailMessage } from './types.js'

export const BODY_TTL = 10 * 60_000
export const FOLDER_TTL = 5 * 60_000
export const BODY_CACHE_MAX = 40

export type BodyEntry = {
  at: number
  message: MailMessage
  /** 附件字节只在内存里；空数组 = 这条是从库里拼出来的，没有字节（下载时再回源） */
  attachments: Buffer[]
  /** 写入时的文件夹 UIDVALIDITY 快照（用于二次校验，防止编号复用串信） */
  uidValidity?: string
}

export const bodyCache = new Map<string, BodyEntry>()
export const folderCache = new Map<string, { at: number; folders: FolderInfo[] }>()

// 单调世代号：UIDVALIDITY 重置、按 UID 删除或账号身份变更时递增，阻止在途的旧请求回填缓存。
const accountEpochs = new Map<number, number>()
const folderEpochs = new Map<string, number>()

const KEY_SEP = '\u0000'

function accountPrefix(accountId: number): string {
  return accountId + KEY_SEP
}

function folderPrefix(accountId: number, folder: string): string {
  return accountId + KEY_SEP + folder + KEY_SEP
}

export function bodyKey(accountId: number, folder: string, uid: number): string {
  return folderPrefix(accountId, folder) + uid
}

export function accountEpoch(accountId: number): number {
  return accountEpochs.get(accountId) ?? 0
}

export function folderEpoch(accountId: number, folder: string): string {
  return accountEpoch(accountId) + ':' + (folderEpochs.get(folderPrefix(accountId, folder)) ?? 0)
}

export function bumpFolderEpoch(accountId: number, folder: string): void {
  const k = folderPrefix(accountId, folder)
  folderEpochs.set(k, (folderEpochs.get(k) ?? 0) + 1)
}

export function bumpAccountEpoch(accountId: number): void {
  accountEpochs.set(accountId, accountEpoch(accountId) + 1)
}

/** 清理某个账号-文件夹的内存正文缓存并递增世代号（包括按 UID 删，阻止在途旧 fetchBody 回填）。 */
export function clearFolderCaches(accountId: number, folder: string, uids?: number[]): void {
  const prefix = folderPrefix(accountId, folder)
  bumpFolderEpoch(accountId, folder)
  if (uids) {
    for (const uid of uids) bodyCache.delete(prefix + uid)
    return
  }
  for (const k of [...bodyCache.keys()]) if (k.startsWith(prefix)) bodyCache.delete(k)
}

/** 账号删改后清掉它的缓存并递增世代号（改密码/换服务器后旧正文和在途请求不该再落回缓存） */
export function clearAccountCaches(accountId: number) {
  bumpAccountEpoch(accountId)
  const prefix = accountPrefix(accountId)
  for (const k of [...bodyCache.keys()]) if (k.startsWith(prefix)) bodyCache.delete(k)
  folderCache.delete(String(accountId))
}

export function pruneBodyCache() {
  while (bodyCache.size > BODY_CACHE_MAX) {
    const oldest = bodyCache.keys().next().value as string | undefined
    if (oldest === undefined) break
    bodyCache.delete(oldest)
  }
}