import { simpleParser } from 'mailparser'
import type { ImapFlow } from 'imapflow'
import { t } from '../../../i18n.js'
import { BODY_TTL, FOLDER_TTL, bodyKey } from '../domain/cache-keys.js'
import { friendlyError, proxyOf } from '../domain/errors.js'
import { addrList, addrOne, toIso } from '../domain/parse.js'
import type { MailMessageRepository, MailReadOnlyImapPort, ReadOnlyMailboxSession } from '../domain/repositories.js'
import { filterSelectable, sortFolders, toRow } from '../domain/rows.js'
import type { BodyEntry, FolderInfo, MailAccountRow, MailMessage, MailRow } from '../domain/types.js'
import {
  OP_TIMEOUT,
  dropAllConnections,
  dropConnection,
  getClient,
  isEncrypted,
  makeClient,
  withMailbox,
  withTimeout,
} from './imap-pool.js'
import { bodyCache, folderCache, folderEpoch, pruneBodyCache } from './memory-mail-cache.js'

const MAX_MESSAGE_BYTES = 25 * 1024 * 1024

export async function testConnection(input: {
  host: string; port: number; username: string; password: string; security: string; proxy?: string
}): Promise<{ server: string; folders: number; encrypted: boolean }> {
  const client = makeClient(input as any)
  try {
    await withTimeout(client.connect(), OP_TIMEOUT, t('连接 IMAP 服务器'))
    if (input.security === 'starttls' && !isEncrypted(client)) {
      throw new Error(t('服务器不支持 STARTTLS，请改用 SSL/TLS（993 端口）'))
    }
    const list = await withTimeout(client.list(), OP_TIMEOUT, t('获取文件夹列表'))
    return { server: String((client as any).serverInfo?.name || ''), folders: list.length, encrypted: isEncrypted(client) }
  } catch (err) {
    throw new Error(friendlyError(err, proxyOf(input)))
  } finally {
    try { await withTimeout(client.logout(), 3000, t('断开')) } catch { try { client.close() } catch { /* ignore */ } }
  }
}

export async function listFolders(a: MailAccountRow, fresh = false): Promise<FolderInfo[]> {
  const key = String(a.id)
  const hit = folderCache.get(key)
  if (!fresh && hit && Date.now() - hit.at < FOLDER_TTL) return hit.folders
  const client = await getClient(a)
  const raw = await withTimeout(client.list(), OP_TIMEOUT, t('获取文件夹列表'))
  const folders = sortFolders(filterSelectable(raw))
  folderCache.set(key, { at: Date.now(), folders })
  return folders
}

export function folderSnapshot(client: ImapFlow): { uidValidity: string; uidNext: number; exists: number } {
  const mb: any = (client as any).mailbox || {}
  return {
    uidValidity: mb.uidValidity === undefined || mb.uidValidity === null ? '' : String(mb.uidValidity),
    uidNext: Number(mb.uidNext || 0),
    exists: Number(mb.exists || 0),
  }
}

export async function searchUids(client: ImapFlow): Promise<{ all: number[]; unseen: number[] }> {
  const all = (await client.search({ all: true }, { uid: true })) || []
  const unseen = (await client.search({ seen: false }, { uid: true })) || []
  return {
    all: Array.isArray(all) ? all.map(Number) : [],
    unseen: Array.isArray(unseen) ? unseen.map(Number) : [],
  }
}

export async function fetchEnvelopes(
  client: ImapFlow,
  accountId: number,
  folder: string,
  uids: number[],
): Promise<MailRow[]> {
  if (!uids.length) return []
  const out: MailRow[] = []
  for await (const m of client.fetch(uids, {
    uid: true, envelope: true, flags: true, internalDate: true, size: true,
    bodyParts: [{ key: 'TEXT', maxLength: 800 }],
  } as any, { uid: true })) {
    out.push(toRow(accountId, folder, m))
  }
  return out
}

export async function fetchBodyFromImap(a: MailAccountRow, folder: string, uid: number): Promise<BodyEntry> {
  return withMailbox(a, folder, async (client) => {
    const m: any = await client.fetchOne(String(uid), { uid: true, source: true } as any, { uid: true })
    if (!m || !m.source) throw new Error(t('邮件不存在，可能已被删除或移动'))
    if (m.source.length > MAX_MESSAGE_BYTES) throw new Error(t('邮件超过 25 MB，本页面不下载这么大的邮件'))
    const parsed = await simpleParser(m.source)
    const attachments: Buffer[] = parsed.attachments.map((att: any) => Buffer.from(att.content || Buffer.alloc(0)))
    const message: MailMessage = {
      accountId: a.id,
      folder,
      uid,
      subject: String(parsed.subject || '').trim() || t('(无主题)'),
      from: addrOne(parsed.from),
      to: addrList(parsed.to),
      cc: addrList(parsed.cc),
      date: toIso(parsed.date),
      messageId: parsed.messageId || null,
      text: String(parsed.text || ''),
      html: typeof parsed.html === 'string' && parsed.html.trim() ? parsed.html : null,
      attachments: parsed.attachments.map((att: any, i: number) => ({
        index: i,
        filename: String(att.filename || t('附件 {n}', { n: i + 1 })),
        size: Number(att.size || 0),
        contentType: String(att.contentType || 'application/octet-stream'),
        cid: att.cid ? String(att.cid).replace(/^<|>$/g, '') : null,
      })),
    }
    return { at: Date.now(), message, attachments }
  })
}

export class ReadOnlyImapClientAdapter implements MailReadOnlyImapPort {
  constructor(private readonly repo: MailMessageRepository) {}

  testConnection = testConnection
  listFolders = listFolders
  dropConnection = dropConnection
  dropAllConnections = dropAllConnections

  async getMessage(
    a: MailAccountRow,
    folder: string,
    uid: number,
    opts: { fresh?: boolean; needAttachments?: boolean } = {},
  ): Promise<BodyEntry> {
    const key = bodyKey(a.id, folder, uid)
    const currentUidValidity = (await this.repo.getState(a.id, folder))?.uid_validity ?? ''
    const hit = bodyCache.get(key)
    const versionOk = !hit?.uidValidity || !currentUidValidity || hit.uidValidity === currentUidValidity
    const hasAllBytes = !!hit && hit.attachments.length >= hit.message.attachments.length
    if (hit && versionOk && !opts.fresh && Date.now() - hit.at < BODY_TTL && (!opts.needAttachments || hasAllBytes)) {
      bodyCache.delete(key)
      bodyCache.set(key, hit)
      return hit
    }
    if (!opts.fresh && !opts.needAttachments) {
      const stored = await this.repo.getBody(a.id, folder, uid)
      if (stored) {
        const entry: BodyEntry = { at: Date.now(), message: stored, attachments: [], uidValidity: currentUidValidity }
        bodyCache.set(key, entry)
        pruneBodyCache()
        return entry
      }
    }
    const epoch = folderEpoch(a.id, folder)
    const entry = await fetchBodyFromImap(a, folder, uid)
    if (folderEpoch(a.id, folder) !== epoch || !(await this.repo.hasMessage(a.id, folder, uid))) {
      return entry
    }
    const nextUidValidity = (await this.repo.getState(a.id, folder))?.uid_validity ?? currentUidValidity
    const tagged: BodyEntry = { ...entry, uidValidity: nextUidValidity }
    try {
      await this.repo.putBody(tagged.message)
    } catch (err) {
      console.warn('[mail] 正文落库失败 account=' + a.id + ' uid=' + uid + ' ' + String(err))
    }
    bodyCache.set(key, tagged)
    pruneBodyCache()
    return tagged
  }

  async withReadOnlySession<T>(
    a: MailAccountRow,
    folder: string,
    isStale: () => boolean,
    fn: (session: ReadOnlyMailboxSession) => Promise<T>,
  ): Promise<{ aborted: true } | { aborted: false; value: T }> {
    const client = await getClient(a)
    if (isStale()) return { aborted: true }
    const lock = await withTimeout(
      client.getMailboxLock(folder, { readOnly: true } as any),
      OP_TIMEOUT,
      t('打开文件夹 {name}', { name: folder }),
    )
    try {
      if (isStale()) return { aborted: true }
      const session: ReadOnlyMailboxSession = {
        snapshot: () => folderSnapshot(client),
        searchUids: () => searchUids(client),
        fetchEnvelopes: (uids) => withTimeout(fetchEnvelopes(client, a.id, folder, uids), 120_000, t('抓取邮件列表')),
      }
      const value = await fn(session)
      return { aborted: false, value }
    } finally {
      try { lock.release() } catch { /* ignore */ }
    }
  }
}
