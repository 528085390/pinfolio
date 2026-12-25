import { DATA_DIR, db } from '../db.js'
import { normalizeAccountInput, publicAccount, sameMailboxIdentity } from '../contexts/mail/domain/identity.js'
import { normalizeProxy } from '../contexts/mail/domain/proxy.js'
import type { AccountInput, MailAccountPublic, MailAccountRow, NormalizedAccountInput, Security } from '../contexts/mail/domain/types.js'
import { SqliteMailAccountRepository } from '../contexts/mail/infrastructure/mail-account-repo.js'

const defaultStore = new SqliteMailAccountRepository(db, DATA_DIR)

export { normalizeAccountInput, normalizeProxy, publicAccount, sameMailboxIdentity }
export type { AccountInput, MailAccountPublic, MailAccountRow, Security }

export const listAccounts = (includeDisabled = true) => defaultStore.listAccounts(includeDisabled)
export const getAccount = (id: number) => defaultStore.getAccount(id)
export const createAccount = (v: NormalizedAccountInput) => defaultStore.createAccount(v)
export const updateAccount = (id: number, v: Partial<NormalizedAccountInput>) => defaultStore.updateAccount(id, v)
export const deleteAccount = (id: number) => defaultStore.deleteAccount(id)
export const localReadKeys = (accountIds: number[], folder: string) => defaultStore.localReadKeys(accountIds, folder)
export const markLocalRead = (accountId: number, folder: string, uid: number) => defaultStore.markLocalRead(accountId, folder, uid)
export const unmarkLocalRead = (accountId: number, folder: string, uid: number) => defaultStore.unmarkLocalRead(accountId, folder, uid)
export const clearLocalRead = (accountId?: number) => defaultStore.clearLocalRead(accountId)
export const deleteLocalRead = (accountId: number, folder: string, uids?: number[]) => defaultStore.deleteLocalRead(accountId, folder, uids)
export const localReadCount = () => defaultStore.localReadCount()
