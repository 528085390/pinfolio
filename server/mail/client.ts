import { db } from '../db.js'
import type { MailAccountRow } from '../contexts/mail/domain/types.js'
import {
  ReadOnlyImapClientAdapter,
  fetchBodyFromImap,
  fetchEnvelopes,
  folderSnapshot,
  listFolders,
  searchUids,
  testConnection,
} from '../contexts/mail/infrastructure/imap-client.js'
import { SqliteMailMessageRepository } from '../contexts/mail/infrastructure/sqlite-mail-repo.js'

const defaultClient = new ReadOnlyImapClientAdapter(new SqliteMailMessageRepository(db))

export const FETCH_CHUNK = 100
export { fetchBodyFromImap, fetchEnvelopes, folderSnapshot, listFolders, searchUids, testConnection }

export const getMessage = (
  a: MailAccountRow,
  folder: string,
  uid: number,
  opts?: { fresh?: boolean; needAttachments?: boolean },
) => defaultClient.getMessage(a, folder, uid, opts)

export { clearAccountCaches } from './cache.js'
export { dropAllConnections, dropConnection, withMailbox, getClient, OP_TIMEOUT, withTimeout } from './pool.js'
export { friendlyError, proxyOf } from './errors.js'
export { snippetFromText } from './parse.js'
export type { Addr, FolderInfo, MailAttachment, MailMessage, MailRow } from './types.js'
