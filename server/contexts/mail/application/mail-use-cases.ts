import { t } from '../../../i18n.js'
import { NotFoundError, ValidationError } from '../../../shared/domain/errors.js'
import { friendlyError, proxyOf } from '../domain/errors.js'
import { normalizeAccountInput, publicAccount, sameMailboxIdentity } from '../domain/identity.js'
import {
  DEFAULT_FOLDER,
  decorateItems,
  fillTestInput,
  mergeAccountCounts,
  missingTestField,
  parseAttachmentQuery,
  parseClearQuery,
  parseListQuery,
  parseMarkBody,
  pickTargets,
  posInt,
  testInputFrom,
} from '../domain/params.js'
import type {
  MailAccountRepository,
  MailCachePort,
  MailLocalReadRepository,
  MailMessageRepository,
  MailReadOnlyImapPort,
  MailSyncPort,
} from '../domain/repositories.js'
import type { AccountInput, MailAccountRow } from '../domain/types.js'

export interface MailUseCasesDeps {
  accounts: MailAccountRepository
  messages: MailMessageRepository
  localRead: MailLocalReadRepository
  cache: MailCachePort
  imap: MailReadOnlyImapPort
  sync: MailSyncPort
}

function withDeadline<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return new Promise<T | null>((resolve, reject) => {
    const timer = setTimeout(() => resolve(null), ms)
    p.then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}

export class MailUseCases {
  constructor(private readonly deps: MailUseCasesDeps) {}

  private async pullFresh(target: MailAccountRow[], folder: string, budgetMs?: number): Promise<void> {
    const budget = Math.max(200, budgetMs ?? Math.max(1000, Number(process.env.MAIL_SYNC_REQUEST_MS || 8000)))
    const maxNew = Math.max(1, Number(process.env.MAIL_SYNC_INTERACTIVE_MAX_NEW || 500))
    await Promise.all(target.filter((a) => !this.deps.sync.isSyncing(a.id, folder)).map(async (a) => {
      try {
        await withDeadline(this.deps.sync.syncFolder(a, folder, { maxNew }), budget)
      } catch {
        // 同步失败已写入 mail_sync_state，前端显示在对应账号上
      }
    }))
  }

  private async syncInfo(ids: number[], folder: string) {
    const allAccounts = await this.deps.accounts.listAccounts()
    const states = (await this.deps.messages.listStates()).filter((s) => s.folder === folder && ids.includes(Number(s.account_id)))
    const errors = states
      .filter((s) => s.status === 'error')
      .map((s) => {
        const acc = allAccounts.find((a) => a.id === Number(s.account_id))
        return { accountId: Number(s.account_id), label: acc?.label || acc?.email || acc?.username || '', error: s.error }
      })
    const done = states.reduce((n, s) => n + (Number(s.done) || 0), 0)
    const total = states.reduce((n, s) => n + (Number(s.total) || 0), 0)
    const times = states.map((s) => (s.last_sync_at ? Date.parse(s.last_sync_at) : 0)).filter((n) => Number.isFinite(n) && n > 0)
    return {
      errors,
      progress: total > 0 ? { done, total } : null,
      lastSyncAt: times.length ? Math.max(...times) : 0,
    }
  }

  async listAccountsWithCounts(folderRaw?: string, withCounts = false) {
    const accounts = await this.deps.accounts.listAccounts()
    const folder = folderRaw || DEFAULT_FOLDER
    const enabledIds = accounts.filter((a) => a.enabled === 1).map((a) => a.id)
    const counts = withCounts ? await this.deps.messages.folderCounts(enabledIds, folder) : {}
    const { errors } = await this.syncInfo(enabledIds, folder)
    return { accounts: mergeAccountCounts(accounts.map((a) => publicAccount(a)), counts, errors) }
  }

  async createAccount(body: AccountInput) {
    const parsed = normalizeAccountInput(body)
    if ('error' in parsed) throw new ValidationError(parsed.error)
    if (!parsed.value.password) throw new ValidationError(t('请填写密码 / 授权码'))
    const row = await this.deps.accounts.createAccount(parsed.value)
    this.deps.sync.syncInBackground(row, DEFAULT_FOLDER)
    return publicAccount(row)
  }

  async updateAccount(id: number, body: AccountInput) {
    const prev = await this.deps.accounts.getAccount(id)
    if (!prev) throw new NotFoundError(t('账号不存在'))
    const parsed = normalizeAccountInput(body)
    if ('error' in parsed) throw new ValidationError(parsed.error)
    const row = (await this.deps.accounts.updateAccount(id, parsed.value))!
    this.deps.imap.dropConnection(id)
    this.deps.cache.clearAccountCaches(id)
    this.deps.sync.invalidateAccountSync(id)
    if (!sameMailboxIdentity(prev, row)) {
      await this.deps.messages.purgeAccount(id)
      await this.deps.localRead.clearLocalRead(id)
    }
    this.deps.sync.syncInBackground(row, DEFAULT_FOLDER)
    return publicAccount(row)
  }

  async deleteAccount(id: number) {
    const ok = await this.deps.accounts.deleteAccount(id)
    this.deps.imap.dropConnection(id)
    this.deps.cache.clearAccountCaches(id)
    this.deps.sync.invalidateAccountSync(id)
    await this.deps.messages.purgeAccount(id)
    if (!ok) throw new NotFoundError(t('账号不存在'))
    return { ok: true }
  }

  async testConnection(body: any): Promise<{ ok: true; server: string; folders: number; encrypted: boolean } | { ok: false; status: 400 | 404; error: string }> {
    let input = testInputFrom(body)
    if (body?.id) {
      const acc = await this.deps.accounts.getAccount(Number(body.id))
      if (!acc) return { ok: false, status: 404, error: t('账号不存在') }
      input = fillTestInput(input, body, acc)
    }
    if (missingTestField(input)) return { ok: false, status: 400, error: t('服务器地址、用户名、密码都要填') }
    try {
      const res = await this.deps.imap.testConnection(input)
      return { ok: true, ...res }
    } catch (err) {
      return { ok: false, status: 400, error: friendlyError(err, proxyOf({ proxy: input.proxy })) }
    }
  }

  async listFolders(accountId: number, fresh = false) {
    const acc = await this.deps.accounts.getAccount(accountId)
    if (!acc) throw new NotFoundError(t('账号不存在'))
    try {
      return { ok: true as const, folders: await this.deps.imap.listFolders(acc, fresh) }
    } catch (err) {
      return { ok: false as const, error: friendlyError(err, proxyOf(acc)), folders: [] }
    }
  }

  async listMessages(query: Record<string, string | undefined>) {
    const accounts = (await this.deps.accounts.listAccounts()).filter((a) => a.enabled === 1)
    const { which, folder, limit, offset, fresh } = parseListQuery(query)
    if (!accounts.length) {
      return {
        ok: true as const,
        data: {
          items: [], total: 0, unseen: 0, hasMore: false, errors: [], partial: false,
          fetchedAt: 0, syncing: false, progress: null, noAccounts: true,
        },
      }
    }
    const target = pickTargets(accounts, which)
    if (!target.length) return { ok: false as const, status: 404 as const, error: t('账号不存在或已停用') }

    const needSync: MailAccountRow[] = []
    for (const a of target) {
      if (!(await this.deps.messages.getState(a.id, folder))) needSync.push(a)
    }
    if (fresh) await this.pullFresh(target, folder)
    else if (needSync.length) await this.pullFresh(needSync, folder, Number(process.env.MAIL_SYNC_FIRST_GRACE_MS || 1500))

    const ids = target.map((a) => a.id)
    const { items, total } = await this.deps.messages.pageRows(ids, folder, offset, limit)
    const marks = await this.deps.localRead.localReadKeys(ids, folder)
    const counts = await this.deps.messages.folderCounts(ids, folder)
    const info = await this.syncInfo(ids, folder)
    const unseen = Object.values(counts).reduce((n, v) => n + v.unseen, 0)
    return {
      ok: true as const,
      data: {
        items: decorateItems(items, target, marks),
        total,
        unseen,
        hasMore: offset + items.length < total,
        errors: info.errors,
        partial: info.errors.length > 0,
        fetchedAt: info.lastSyncAt,
        syncing: target.some((a) => this.deps.sync.isSyncing(a.id, folder)) || this.deps.sync.anySyncing(),
        progress: info.progress,
      },
    }
  }

  async getMessage(accountId: number, folderRaw: string | undefined, uidRaw: string | undefined) {
    const acc = await this.deps.accounts.getAccount(accountId)
    if (!acc) return { ok: false as const, status: 404 as const, error: t('账号不存在') }
    const folder = (folderRaw || DEFAULT_FOLDER).trim() || DEFAULT_FOLDER
    const uid = posInt(uidRaw)
    if (uid === null) return { ok: false as const, status: 400 as const, error: t('uid 不合法') }
    try {
      const { message } = await this.deps.imap.getMessage(acc, folder, uid)
      return { ok: true as const, data: { ...message, accountLabel: acc.label, accountEmail: acc.email } }
    } catch (err) {
      return { ok: false as const, status: 502 as const, error: friendlyError(err, proxyOf(acc)) }
    }
  }

  async getAttachment(accountId: number, query: Record<string, string | undefined>) {
    const acc = await this.deps.accounts.getAccount(accountId)
    if (!acc) return { ok: false as const, status: 404 as const, error: t('账号不存在') }
    const q = parseAttachmentQuery(query)
    if ('error' in q) return { ok: false as const, status: 400 as const, error: q.error }
    try {
      const entry = await this.deps.imap.getMessage(acc, q.folder, q.uid, { needAttachments: true })
      const meta = entry.message.attachments[q.index]
      const data = entry.attachments[q.index]
      if (!meta || !data) return { ok: false as const, status: 404 as const, error: t('附件不存在') }
      return { ok: true as const, meta, data }
    } catch (err) {
      return { ok: false as const, status: 502 as const, error: friendlyError(err, proxyOf(acc)) }
    }
  }

  async markLocalRead(body: any) {
    const parsed = parseMarkBody(body)
    if ('error' in parsed) throw new ValidationError(parsed.error)
    if (!(await this.deps.accounts.getAccount(parsed.account))) throw new NotFoundError(t('账号不存在'))
    await this.deps.localRead.markLocalRead(parsed.account, parsed.folder, parsed.uid)
    return { ok: true, marked: await this.deps.localRead.localReadCount() }
  }

  async clearLocalRead(query: Record<string, string | undefined>) {
    const q = parseClearQuery(query)
    if (q.mode === 'all') {
      await this.deps.localRead.clearLocalRead()
      return { ok: true, cleared: 'all' }
    }
    if (q.mode === 'account') {
      await this.deps.localRead.clearLocalRead(q.account)
      return { ok: true, cleared: q.account }
    }
    await this.deps.localRead.unmarkLocalRead(q.account, q.folder, q.uid)
    return { ok: true }
  }

  async getStatus() {
    return {
      marked: await this.deps.localRead.localReadCount(),
      accounts: (await this.deps.accounts.listAccounts()).length,
      syncing: this.deps.sync.anySyncing(),
      states: await this.deps.messages.listStates(),
    }
  }

  shutdown(): void {
    this.deps.imap.dropAllConnections()
  }
}
