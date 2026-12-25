import type {
  BodyEntry,
  FolderInfo,
  MailAccountRow,
  MailMessage,
  MailRow,
  NormalizedAccountInput,
  SyncOutcome,
  SyncStateRow,
  UidFlag,
} from './types.js'

export interface MailAccountRepository {
  listAccounts(includeDisabled?: boolean): MailAccountRow[]
  getAccount(id: number): MailAccountRow | undefined
  createAccount(v: NormalizedAccountInput): MailAccountRow
  updateAccount(id: number, v: Partial<NormalizedAccountInput>): MailAccountRow | undefined
  deleteAccount(id: number): boolean
}

export interface MailLocalReadRepository {
  localReadKeys(accountIds: number[], folder: string): Set<string>
  markLocalRead(accountId: number, folder: string, uid: number): void
  unmarkLocalRead(accountId: number, folder: string, uid: number): void
  clearLocalRead(accountId?: number): void
  deleteLocalRead(accountId: number, folder: string, uids?: number[]): number
  localReadCount(): number
}

export interface MailMessageRepository {
  insertRows(accountId: number, folder: string, rows: MailRow[]): number
  deleteRows(accountId: number, folder: string, uids?: number[]): number
  uidFlags(accountId: number, folder: string): UidFlag[]
  applyFlags(accountId: number, folder: string, changes: UidFlag[]): number
  hasMessage(accountId: number, folder: string, uid: number): boolean
  countRows(accountId: number, folder: string): number
  pageRows(accountIds: number[], folder: string, offset: number, limit: number): { items: MailRow[]; total: number }
  putBody(message: MailMessage): void
  getBody(accountId: number, folder: string, uid: number): MailMessage | undefined
  deleteBodies(accountId: number, folder?: string, uids?: number[]): number
  getState(accountId: number, folder: string): SyncStateRow | undefined
  listStates(): SyncStateRow[]
  saveState(v: {
    accountId: number
    folder: string
    uidValidity: string
    uidNext: number
    total: number
    unseen: number
    done: number
    status: string
    error: string
    lastSyncAt: string | null
    ms: number
  }): void
  markStatus(accountId: number, folder: string, status: string, error?: string): void
  setProgress(accountId: number, folder: string, done: number, total: number): void
  purgeAccount(accountId: number): void
  folderCounts(accountIds: number[], folder: string): Record<number, { unseen: number; total: number }>
}

export interface MailCachePort {
  accountEpoch(accountId: number): number
  folderEpoch(accountId: number, folder: string): string
  clearFolderCaches(accountId: number, folder: string, uids?: number[]): void
  clearAccountCaches(accountId: number): void
}

export interface ReadOnlyMailboxSession {
  snapshot(): { uidValidity: string; uidNext: number; exists: number }
  searchUids(): Promise<{ all: number[]; unseen: number[] }>
  fetchEnvelopes(uids: number[]): Promise<MailRow[]>
}

export interface MailReadOnlyImapPort {
  testConnection(input: {
    host: string
    port: number
    username: string
    password: string
    security: string
    proxy?: string
  }): Promise<{ server: string; folders: number; encrypted: boolean }>
  listFolders(a: MailAccountRow, fresh?: boolean): Promise<FolderInfo[]>
  getMessage(
    a: MailAccountRow,
    folder: string,
    uid: number,
    opts?: { fresh?: boolean; needAttachments?: boolean },
  ): Promise<BodyEntry>
  withReadOnlySession<T>(
    a: MailAccountRow,
    folder: string,
    isStale: () => boolean,
    fn: (session: ReadOnlyMailboxSession) => Promise<T>,
  ): Promise<{ aborted: true } | { aborted: false; value: T }>
  dropConnection(accountId: number): void
  dropAllConnections(): void
}

export interface MailSyncPort {
  syncFolder(a: MailAccountRow, folder: string, opts?: { maxNew?: number }): Promise<SyncOutcome>
  syncInBackground(a: MailAccountRow, folder: string, opts?: { maxNew?: number }): void
  isSyncing(accountId: number, folder: string): boolean
  anySyncing(): boolean
  invalidateAccountSync(accountId: number): void
}
