import { DATA_DIR, db } from '../db.js'
import { MailUseCases } from '../contexts/mail/application/mail-use-cases.js'
import { ReadOnlyImapClientAdapter } from '../contexts/mail/infrastructure/imap-client.js'
import { SqliteMailAccountRepository } from '../contexts/mail/infrastructure/mail-account-repo.js'
import { MemoryMailCacheAdapter } from '../contexts/mail/infrastructure/memory-mail-cache.js'
import { SqliteMailMessageRepository } from '../contexts/mail/infrastructure/sqlite-mail-repo.js'
import { createMailRouteFromUseCases } from '../contexts/mail/interfaces/http/mail-route.js'
import { defaultSyncService } from './sync.js'

const accountRepo = new SqliteMailAccountRepository(db, DATA_DIR)
const messageRepo = new SqliteMailMessageRepository(db)
const cacheAdapter = new MemoryMailCacheAdapter()
const imapAdapter = new ReadOnlyImapClientAdapter(messageRepo)
const useCases = new MailUseCases({
  accounts: accountRepo,
  messages: messageRepo,
  localRead: accountRepo,
  cache: cacheAdapter,
  imap: imapAdapter,
  sync: defaultSyncService,
})

export const mailRoute = createMailRouteFromUseCases(useCases)

export function shutdownMail(): void {
  useCases.shutdown()
}
