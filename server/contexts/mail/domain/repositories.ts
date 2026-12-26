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

export type MaybePromise<T> = T | Promise<T>

export interface MailAccountRepository {
  listAccounts(includeDisabled?: boolean): MaybePromise<MailAccountRow[]>
  getAccount(id: number): MaybePromise<MailAccountRow | undefined>
  createAccount(v: NormalizedAccountInput): MaybePromise<MailAccountRow>
  updateAccount(id: number, v: Partial<NormalizedAccountInput>): MaybePromise<MailAccountRow | undefined>
  deleteAccount(id: number): MaybePromise<boolean>
}

export interface MailLocalReadRepository {
  localReadKeys(accountIds: number[], folder: string): MaybePromise<Set<string>>
  markLocalRead(accountId: number, folder: string, uid: number): MaybePromise<void>
  unmarkLocalRead(accountId: number, folder: string, uid: number): MaybePromise<void>
  clearLocalRead(accountId?: number): MaybePromise<void>
  deleteLocalRead(accountId: number, folder: string, uids?: number[]): MaybePromise<number>
  localReadCount(): MaybePromise<number>
}

export interface MailMessageRepository {
  insertRows(accountId: number, folder: string, rows: MailRow[]): MaybePromise<number>
  deleteRows(accountId: number, folder: string, uids?: number[]): MaybePromise<number>
  uidFlags(accountId: number, folder: string): MaybePromise<UidFlag[]>
  applyFlags(accountId: number, folder: string, changes: UidFlag[]): MaybePromise<number>
  hasMessage(accountId: number, folder: string, uid: number): MaybePromise<boolean>
  countRows(accountId: number, folder: string): MaybePromise<number>
  pageRows(accountIds: number[], folder: string, offset: number, limit: number): MaybePromise<{ items: MailRow[]; total: number }>
  putBody(message: MailMessage): MaybePromise<void>
  getBody(accountId: number, folder: string, uid: number): MaybePromise<MailMessage | undefined>
  deleteBodies(accountId: number, folder?: string, uids?: number[]): MaybePromise<number>
  getState(accountId: number, folder: string): MaybePromise<SyncStateRow | undefined>
  listStates(): MaybePromise<SyncStateRow[]>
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
  }): MaybePromise<void>
  markStatus(accountId: number, folder: string, status: string, error?: string): MaybePromise<void>
  setProgress(accountId: number, folder: string, done: number, total: number): MaybePromise<void>
  purgeAccount(accountId: number): MaybePromise<void>
  folderCounts(accountIds: number[], folder: string): MaybePromise<Record<number, { unseen: number; total: number }>>
  /** 可选原子批次提交：在同一短事务内写入邮件头并更新同步进度（PG17 路径使用）。 */
  commitBatch?(accountId: number, folder: string, rows: MailRow[], done: number, total: number): MaybePromise<void>
  /** 可选原子重置：在同一短事务内清空某账号+文件夹的 messages/bodies/local_read/sync_state。 */
  resetFolder?(accountId: number, folder: string): MaybePromise<void>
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
