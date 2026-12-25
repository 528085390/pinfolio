export const BODY_TTL = 10 * 60_000
export const FOLDER_TTL = 5 * 60_000
export const BODY_CACHE_MAX = 40
export const KEY_SEP = '\u0000'

export function accountPrefix(accountId: number): string {
  return accountId + KEY_SEP
}

export function folderPrefix(accountId: number, folder: string): string {
  return accountId + KEY_SEP + folder + KEY_SEP
}

export function bodyKey(accountId: number, folder: string, uid: number): string {
  return folderPrefix(accountId, folder) + uid
}

export function formatFolderEpoch(accEpoch: number, fldEpoch: number): string {
  return accEpoch + ':' + fldEpoch
}
