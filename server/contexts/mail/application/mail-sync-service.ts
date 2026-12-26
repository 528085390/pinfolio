import { t } from '../../../i18n.js'
import { chunk, diffUids, fetchOrder, flagChanges } from '../domain/diff.js'
import { friendlyError, proxyOf } from '../domain/errors.js'
import type {
  MailAccountRepository,
  MailCachePort,
  MailLocalReadRepository,
  MailMessageRepository,
  MailReadOnlyImapPort,
  MailSyncPort,
} from '../domain/repositories.js'
import type { MailAccountRow, SyncOutcome } from '../domain/types.js'

export const FETCH_CHUNK = 100

export interface MailSyncServiceDeps {
  accounts: MailAccountRepository
  messages: MailMessageRepository
  localRead: MailLocalReadRepository
  cache: MailCachePort
  imap: MailReadOnlyImapPort
  nowIso?: () => string
}

export class MailSyncService implements MailSyncPort {
  private readonly inflight = new Map<string, Promise<SyncOutcome>>()
  private readonly nowIso: () => string

  constructor(private readonly deps: MailSyncServiceDeps) {
    this.nowIso = deps.nowIso ?? (() => new Date().toISOString())
  }

  private keyOf(accountId: number, folder: string): string {
    return accountId + '\u0000' + folder
  }

  isSyncing(accountId: number, folder: string): boolean {
    return this.inflight.has(this.keyOf(accountId, folder))
  }

  anySyncing(): boolean {
    return this.inflight.size > 0
  }

  invalidateAccountSync(accountId: number): void {
    const prefix = accountId + '\u0000'
    for (const k of [...this.inflight.keys()]) {
      if (k.startsWith(prefix)) this.inflight.delete(k)
    }
  }

  syncFolder(a: MailAccountRow, folder: string, opts: { maxNew?: number } = {}): Promise<SyncOutcome> {
    const k = this.keyOf(a.id, folder)
    const cur = this.inflight.get(k)
    if (cur) return cur
    const p = this.runSync(a, folder, opts)
    this.inflight.set(k, p)
    const cleanup = () => {
      if (this.inflight.get(k) === p) this.inflight.delete(k)
    }
    p.then(cleanup, cleanup)
    return p
  }

  private async runSync(a: MailAccountRow, folder: string, opts: { maxNew?: number }): Promise<SyncOutcome> {
    const started = Date.now()
    const epoch = this.deps.cache.accountEpoch(a.id)
    const isStale = () => this.deps.cache.accountEpoch(a.id) !== epoch
    const abortedOutcome = (): SyncOutcome => ({
      accountId: a.id,
      folder,
      added: 0,
      removed: 0,
      flags: 0,
      total: 0,
      unseen: 0,
      done: 0,
      partial: false,
      ms: Date.now() - started,
    })

    await this.deps.messages.markStatus(a.id, folder, 'syncing', '')
    try {
      const sessionRes = await this.deps.imap.withReadOnlySession(a, folder, isStale, async (session) => {
        if (isStale()) return null
        const snap = session.snapshot()
        const prev = await this.deps.messages.getState(a.id, folder)
        const reset = !!prev && !!snap.uidValidity && !!prev.uid_validity && prev.uid_validity !== snap.uidValidity
        if (reset) {
          if (this.deps.messages.resetFolder) {
            await this.deps.messages.resetFolder(a.id, folder)
          } else {
            await this.deps.messages.deleteRows(a.id, folder)
            await this.deps.messages.deleteBodies(a.id, folder)
            await this.deps.localRead.deleteLocalRead(a.id, folder)
          }
          this.deps.cache.clearFolderCaches(a.id, folder)
        }
        const local = reset ? [] : await this.deps.messages.uidFlags(a.id, folder)
        const remote = await session.searchUids()
        if (isStale()) return null
        const { added, removed } = diffUids(local.map((r) => r.uid), remote.all)
        if (removed.length) {
          await this.deps.messages.deleteRows(a.id, folder, removed)
          await this.deps.messages.deleteBodies(a.id, folder, removed)
          await this.deps.localRead.deleteLocalRead(a.id, folder, removed)
          this.deps.cache.clearFolderCaches(a.id, folder, removed)
        }
        const queue = fetchOrder(added)
        const take = opts.maxNew && opts.maxNew > 0 ? queue.slice(0, opts.maxNew) : queue
        let done = await this.deps.messages.countRows(a.id, folder)
        await this.deps.messages.setProgress(a.id, folder, done, remote.all.length)
        for (const batch of chunk(take, FETCH_CHUNK)) {
          const rows = await session.fetchEnvelopes(batch)
          if (isStale()) return null
          const nextDone = done + rows.length
          if (this.deps.messages.commitBatch) {
            await this.deps.messages.commitBatch(a.id, folder, rows, nextDone, remote.all.length)
          } else {
            await this.deps.messages.insertRows(a.id, folder, rows)
            await this.deps.messages.setProgress(a.id, folder, nextDone, remote.all.length)
          }
          done = nextDone
        }
        if (isStale()) return null
        const unseen = new Set(remote.unseen)
        const flags = flagChanges(await this.deps.messages.uidFlags(a.id, folder), unseen)
        if (flags.length) await this.deps.messages.applyFlags(a.id, folder, flags)
        if (isStale()) return null
        const outcome: SyncOutcome = {
          accountId: a.id,
          folder,
          added: take.length,
          removed: removed.length,
          flags: flags.length,
          total: remote.all.length,
          unseen: unseen.size,
          done: await this.deps.messages.countRows(a.id, folder),
          partial: take.length < added.length,
          ms: Date.now() - started,
        }
        await this.deps.messages.saveState({
          accountId: a.id,
          folder,
          uidValidity: snap.uidValidity,
          uidNext: snap.uidNext,
          total: outcome.total,
          unseen: outcome.unseen,
          done: outcome.done,
          status: 'idle',
          error: '',
          lastSyncAt: this.nowIso(),
          ms: outcome.ms,
        })
        return outcome
      })
      if (sessionRes.aborted || sessionRes.value === null) return abortedOutcome()
      return sessionRes.value
    } catch (err) {
      if (isStale()) return abortedOutcome()
      const msg = friendlyError(err, proxyOf(a))
      await this.deps.messages.markStatus(a.id, folder, 'error', msg)
      throw new Error(msg)
    }
  }

  syncInBackground(a: MailAccountRow, folder: string, opts: { maxNew?: number } = {}): void {
    this.syncFolder(a, folder, opts).catch((err) => {
      console.warn('[mail] 同步失败 account=' + a.id + ' folder=' + folder + ' ' + (err instanceof Error ? err.message : String(err)))
    })
  }

  syncAllInBackground(folder = 'INBOX'): void {
    Promise.resolve(this.deps.accounts.listAccounts(false))
      .then((list) => {
        for (const a of list) this.syncInBackground(a, folder)
      })
      .catch((err) => {
        console.warn('[mail] 批量同步读取账号失败 ' + (err instanceof Error ? err.message : String(err)))
      })
  }

  async getSyncErrorLabel(accountId: number): Promise<string> {
    const acc = (await this.deps.accounts.listAccounts()).find((a) => a.id === accountId)
    return acc?.label || acc?.email || acc?.username || t('')
  }
}
