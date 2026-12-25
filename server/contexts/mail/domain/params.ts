import { t } from '../../../i18n.js'

export const DEFAULT_FOLDER = 'INBOX'
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 100

export type ListQuery = { which: string; folder: string; limit: number; offset: number; fresh: boolean }

export function parseListQuery(q: Record<string, string | undefined>): ListQuery {
  const which = (q.account || 'all').trim()
  const folder = (q.folder || DEFAULT_FOLDER).trim() || DEFAULT_FOLDER
  const limit = Math.min(Math.max(Number(q.limit || DEFAULT_LIMIT), 1), MAX_LIMIT)
  const offset = Math.max(Number(q.offset || 0), 0)
  return { which, folder, limit, offset, fresh: q.fresh === '1' }
}

export function pickTargets<T extends { id: number; enabled: number }>(accounts: T[], which: string): T[] {
  return which === 'all' ? accounts : accounts.filter((a) => String(a.id) === which)
}

export function decorateItems<T extends { accountId: number; uid: number }>(
  items: T[],
  target: { id: number; label: string; email: string }[],
  marks: Set<string>,
): (T & { accountLabel: string; accountEmail: string; localRead: boolean })[] {
  return items.map((r) => {
    const acc = target.find((a) => a.id === r.accountId)
    return {
      ...r,
      accountLabel: acc?.label || '',
      accountEmail: acc?.email || '',
      localRead: marks.has(r.accountId + ':' + r.uid),
    }
  })
}

export function mergeAccountCounts<A extends { id: number }>(
  accounts: A[],
  counts: Record<number, { unseen: number; total: number }>,
  errors: { accountId: number; label: string; error: string }[],
): (A & { unseen: number | null; total: number | null; error: string | null })[] {
  return accounts.map((a) => ({
    ...a,
    unseen: counts[a.id]?.unseen ?? null,
    total: counts[a.id]?.total ?? null,
    error: errors.find((e) => e.accountId === a.id)?.error ?? null,
  }))
}

export function posInt(raw: unknown): number | null {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : null
}

export type AttachmentQuery = { folder: string; uid: number; index: number }

export function parseAttachmentQuery(q: Record<string, string | undefined>): AttachmentQuery | { error: string } {
  const folder = (q.folder || DEFAULT_FOLDER).trim() || DEFAULT_FOLDER
  const uid = Number(q.uid)
  const index = Number(q.index)
  if (!Number.isFinite(uid) || uid <= 0 || !Number.isFinite(index) || index < 0) return { error: t('参数不合法') }
  return { folder, uid, index }
}

export function attachmentHeaders(meta: { filename?: string | null; contentType?: string | null }, size: number): Record<string, string> {
  const filename = meta.filename || 'attachment'
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  return {
    'Content-Type': meta.contentType || 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
    'Content-Length': String(size),
    'Cache-Control': 'private, max-age=600',
  }
}

export type TestInput = { host: string; port: number; username: string; password: string; security: string; proxy: string }

export function testInputFrom(body: any): TestInput {
  return {
    host: String(body?.host ?? '').trim(),
    port: Number(body?.port ?? 993),
    username: String(body?.username ?? '').trim(),
    password: body?.password === undefined ? '' : String(body.password),
    security: String(body?.security ?? 'ssl'),
    proxy: body?.proxy === undefined ? '' : String(body.proxy),
  }
}

export function fillTestInput(input: TestInput, body: any, acc: TestInput): TestInput {
  return {
    host: input.host || acc.host,
    port: Number(body?.port ?? acc.port),
    username: input.username || acc.username,
    password: input.password || acc.password,
    security: input.security || acc.security,
    proxy: input.proxy || acc.proxy,
  }
}

export function missingTestField(input: TestInput): boolean {
  return !input.host || !input.username || !input.password
}

export function parseMarkBody(body: any): { account: number; folder: string; uid: number } | { error: string } {
  const account = Number(body?.account)
  const uid = Number(body?.uid)
  const folder = String(body?.folder || DEFAULT_FOLDER)
  if (!Number.isFinite(account) || !Number.isFinite(uid)) return { error: '参数不合法' }
  return { account, folder, uid }
}

export type ClearQuery =
  | { mode: 'all' }
  | { mode: 'account'; account: number }
  | { mode: 'one'; account: number; folder: string; uid: number }

export function parseClearQuery(q: Record<string, string | undefined>): ClearQuery {
  const account = q.account
  const folder = q.folder || DEFAULT_FOLDER
  const uid = Number(q.uid)
  if (account === 'all' || account === undefined) return { mode: 'all' }
  if (!Number.isFinite(uid)) return { mode: 'account', account: Number(account) }
  return { mode: 'one', account: Number(account), folder, uid }
}
