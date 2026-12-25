import { DATA_DIR, db } from '../db.js'
import { MailSyncService } from '../contexts/mail/application/mail-sync-service.js'
import { diffUids, flagChanges } from '../contexts/mail/domain/diff.js'
import type { MailAccountRow, SyncOutcome, UidFlag } from '../contexts/mail/domain/types.js'
import { ReadOnlyImapClientAdapter } from '../contexts/mail/infrastructure/imap-client.js'
import { SqliteMailAccountRepository } from '../contexts/mail/infrastructure/mail-account-repo.js'
import { createMailSyncScheduler } from '../contexts/mail/infrastructure/mail-sync-scheduler.js'
import { MemoryMailCacheAdapter } from '../contexts/mail/infrastructure/memory-mail-cache.js'
import { SqliteMailMessageRepository } from '../contexts/mail/infrastructure/sqlite-mail-repo.js'

const accountRepo = new SqliteMailAccountRepository(db, DATA_DIR)
const messageRepo = new SqliteMailMessageRepository(db)
const cacheAdapter = new MemoryMailCacheAdapter()
const imapAdapter = new ReadOnlyImapClientAdapter(messageRepo)

export const defaultSyncService = new MailSyncService({
  accounts: accountRepo,
  messages: messageRepo,
  localRead: accountRepo,
  cache: cacheAdapter,
  imap: imapAdapter,
})

export { diffUids, flagChanges }
export type { SyncOutcome, UidFlag }

export const isSyncing = (accountId: number, folder: string) => defaultSyncService.isSyncing(accountId, folder)
export const anySyncing = () => defaultSyncService.anySyncing()
export const invalidateAccountSync = (accountId: number) => defaultSyncService.invalidateAccountSync(accountId)
export const syncFolder = (a: MailAccountRow, folder: string, opts?: { maxNew?: number }) => defaultSyncService.syncFolder(a, folder, opts)
export const syncInBackground = (a: MailAccountRow, folder: string, opts?: { maxNew?: number }) => defaultSyncService.syncInBackground(a, folder, opts)
export const syncAllInBackground = (folder = 'INBOX') => defaultSyncService.syncAllInBackground(folder)
export const startMailSync = createMailSyncScheduler(accountRepo, defaultSyncService)
