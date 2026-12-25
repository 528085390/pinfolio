import { db } from '../db.js'
import { chunk } from '../contexts/mail/domain/diff.js'
import type { MailMessage, MailRow, SyncStateRow, UidFlag } from '../contexts/mail/domain/types.js'
import { SqliteMailMessageRepository } from '../contexts/mail/infrastructure/sqlite-mail-repo.js'

const defaultRepo = new SqliteMailMessageRepository(db)

export { chunk }
export type { SyncStateRow, UidFlag }

export const insertRows = (accountId: number, folder: string, rows: MailRow[]) => defaultRepo.insertRows(accountId, folder, rows)
export const deleteRows = (accountId: number, folder: string, uids?: number[]) => defaultRepo.deleteRows(accountId, folder, uids)
export const uidFlags = (accountId: number, folder: string) => defaultRepo.uidFlags(accountId, folder)
export const applyFlags = (accountId: number, folder: string, changes: UidFlag[]) => defaultRepo.applyFlags(accountId, folder, changes)
export const hasMessage = (accountId: number, folder: string, uid: number) => defaultRepo.hasMessage(accountId, folder, uid)
export const countRows = (accountId: number, folder: string) => defaultRepo.countRows(accountId, folder)
export const pageRows = (accountIds: number[], folder: string, offset: number, limit: number) => defaultRepo.pageRows(accountIds, folder, offset, limit)
export const putBody = (message: MailMessage) => defaultRepo.putBody(message)
export const getBody = (accountId: number, folder: string, uid: number) => defaultRepo.getBody(accountId, folder, uid)
export const deleteBodies = (accountId: number, folder?: string, uids?: number[]) => defaultRepo.deleteBodies(accountId, folder, uids)
export const getState = (accountId: number, folder: string) => defaultRepo.getState(accountId, folder)
export const listStates = () => defaultRepo.listStates()
export const saveState = (v: Parameters<SqliteMailMessageRepository['saveState']>[0]) => defaultRepo.saveState(v)
export const markStatus = (accountId: number, folder: string, status: string, error = '') => defaultRepo.markStatus(accountId, folder, status, error)
export const setProgress = (accountId: number, folder: string, done: number, total: number) => defaultRepo.setProgress(accountId, folder, done, total)
export const purgeAccount = (accountId: number) => defaultRepo.purgeAccount(accountId)
export const folderCounts = (accountIds: number[], folder: string) => defaultRepo.folderCounts(accountIds, folder)
