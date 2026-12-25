import type { DatabaseSync } from 'node:sqlite'
import { nowIso } from '../../../db.js'
import { chunk } from '../domain/diff.js'
import type { MailMessageRepository } from '../domain/repositories.js'
import type { Addr, MailMessage, MailRow, SyncStateRow, UidFlag } from '../domain/types.js'

function placeholders(n: number): string {
  return new Array(n).fill('?').join(',')
}

const INSERT_MESSAGE = `INSERT INTO mail_messages
  (account_id, folder, uid, subject, from_name, from_addr, to_json, date, ts, snippet, unread, flagged, size, synced_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(account_id, folder, uid) DO UPDATE SET
    subject = excluded.subject, from_name = excluded.from_name, from_addr = excluded.from_addr,
    to_json = excluded.to_json, date = excluded.date, ts = excluded.ts, snippet = excluded.snippet,
    unread = excluded.unread, flagged = excluded.flagged, size = excluded.size, synced_at = excluded.synced_at`

const INSERT_BODY = `INSERT INTO mail_bodies
  (account_id, folder, uid, subject, from_json, to_json, cc_json, date, message_id, text, html, attachments_json, bytes, fetched_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(account_id, folder, uid) DO UPDATE SET
    subject = excluded.subject, from_json = excluded.from_json, to_json = excluded.to_json, cc_json = excluded.cc_json,
    date = excluded.date, message_id = excluded.message_id, text = excluded.text, html = excluded.html,
    attachments_json = excluded.attachments_json, bytes = excluded.bytes, fetched_at = excluded.fetched_at`

const INSERT_STATE = `INSERT INTO mail_sync_state
  (account_id, folder, uid_validity, uid_next, total, unseen, done, status, error, last_sync_at, ms)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(account_id, folder) DO UPDATE SET
    uid_validity = excluded.uid_validity, uid_next = excluded.uid_next, total = excluded.total,
    unseen = excluded.unseen, done = excluded.done, status = excluded.status, error = excluded.error,
    last_sync_at = excluded.last_sync_at, ms = excluded.ms`

type DbMessage = {
  account_id: number
  folder: string
  uid: number
  subject: string
  from_name: string
  from_addr: string
  to_json: string
  date: string | null
  snippet: string
  unread: number
  flagged: number
  size: number
}

function toRow(r: DbMessage): MailRow {
  let to: Addr[] = []
  try { to = JSON.parse(r.to_json || '[]') } catch { to = [] }
  const from: Addr | null = r.from_addr || r.from_name ? { name: r.from_name, address: r.from_addr } : null
  return {
    accountId: r.account_id,
    folder: r.folder,
    uid: Number(r.uid),
    subject: r.subject,
    from,
    to,
    date: r.date,
    snippet: r.snippet,
    unread: Number(r.unread) === 1,
    flagged: Number(r.flagged) === 1,
    size: Number(r.size),
  }
}

export class SqliteMailMessageRepository implements MailMessageRepository {
  constructor(private readonly db: DatabaseSync) {}

  insertRows(accountId: number, folder: string, rows: MailRow[]): number {
    if (!rows.length) return 0
    const stmt = this.db.prepare(INSERT_MESSAGE)
    const at = nowIso()
    this.db.exec('BEGIN')
    try {
      for (const r of rows) {
        stmt.run(
          accountId, folder, r.uid, r.subject,
          r.from?.name ?? '', r.from?.address ?? '', JSON.stringify(r.to ?? []),
          r.date, r.date ? Date.parse(r.date) : 0, r.snippet,
          r.unread ? 1 : 0, r.flagged ? 1 : 0, r.size ?? 0, at,
        )
      }
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
    return rows.length
  }

  deleteRows(accountId: number, folder: string, uids?: number[]): number {
    if (uids && !uids.length) return 0
    if (!uids) {
      return Number(this.db.prepare('DELETE FROM mail_messages WHERE account_id = ? AND folder = ?').run(accountId, folder).changes)
    }
    let n = 0
    for (const part of chunk(uids, 500)) {
      n += Number(
        this.db.prepare(
          'DELETE FROM mail_messages WHERE account_id = ? AND folder = ? AND uid IN (' + placeholders(part.length) + ')',
        ).run(accountId, folder, ...part).changes,
      )
    }
    return n
  }

  uidFlags(accountId: number, folder: string): UidFlag[] {
    return this.db.prepare('SELECT uid, unread FROM mail_messages WHERE account_id = ? AND folder = ?').all(accountId, folder) as unknown as UidFlag[]
  }

  applyFlags(accountId: number, folder: string, changes: UidFlag[]): number {
    if (!changes.length) return 0
    const stmt = this.db.prepare('UPDATE mail_messages SET unread = ? WHERE account_id = ? AND folder = ? AND uid = ?')
    this.db.exec('BEGIN')
    try {
      for (const c of changes) stmt.run(c.unread, accountId, folder, c.uid)
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
    return changes.length
  }

  hasMessage(accountId: number, folder: string, uid: number): boolean {
    return !!this.db.prepare('SELECT uid FROM mail_messages WHERE account_id = ? AND folder = ? AND uid = ?').get(accountId, folder, uid)
  }

  countRows(accountId: number, folder: string): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM mail_messages WHERE account_id = ? AND folder = ?').get(accountId, folder) as any)?.n ?? 0
  }

  pageRows(accountIds: number[], folder: string, offset: number, limit: number): { items: MailRow[]; total: number } {
    if (!accountIds.length) return { items: [], total: 0 }
    const ph = placeholders(accountIds.length)
    const where = ' WHERE folder = ? AND account_id IN (' + ph + ')'
    const items = (this.db.prepare(
      'SELECT account_id, folder, uid, subject, from_name, from_addr, to_json, date, snippet, unread, flagged, size' +
      ' FROM mail_messages' + where + ' ORDER BY ts DESC, uid DESC, account_id ASC LIMIT ? OFFSET ?',
    ).all(folder, ...accountIds, limit, offset) as unknown as DbMessage[]).map(toRow)
    const total = (this.db.prepare('SELECT COUNT(*) AS n FROM mail_messages' + where).get(folder, ...accountIds) as any)?.n ?? 0
    return { items, total }
  }

  putBody(message: MailMessage): void {
    this.db.prepare(INSERT_BODY).run(
      message.accountId, message.folder, message.uid, message.subject,
      JSON.stringify(message.from), JSON.stringify(message.to ?? []), JSON.stringify(message.cc ?? []),
      message.date, message.messageId, message.text, message.html,
      JSON.stringify(message.attachments ?? []), Buffer.byteLength(message.text || '', 'utf8'), nowIso(),
    )
  }

  getBody(accountId: number, folder: string, uid: number): MailMessage | undefined {
    const r = this.db.prepare('SELECT * FROM mail_bodies WHERE account_id = ? AND folder = ? AND uid = ?').get(accountId, folder, uid) as any
    if (!r) return undefined
    const parse = (v: string | null, fallback: any) => {
      if (!v) return fallback
      try { return JSON.parse(v) } catch { return fallback }
    }
    return {
      accountId: Number(r.account_id),
      folder: String(r.folder),
      uid: Number(r.uid),
      subject: String(r.subject || ''),
      from: parse(r.from_json, null),
      to: parse(r.to_json, []),
      cc: parse(r.cc_json, []),
      date: r.date ?? null,
      messageId: r.message_id ?? null,
      text: String(r.text || ''),
      html: r.html ?? null,
      attachments: parse(r.attachments_json, []),
    }
  }

  deleteBodies(accountId: number, folder?: string, uids?: number[]): number {
    if (uids && !uids.length) return 0
    if (uids && folder !== undefined) {
      let n = 0
      for (const part of chunk(uids, 500)) {
        n += Number(
          this.db.prepare(
            'DELETE FROM mail_bodies WHERE account_id = ? AND folder = ? AND uid IN (' + placeholders(part.length) + ')',
          ).run(accountId, folder, ...part).changes,
        )
      }
      return n
    }
    return Number(
      folder
        ? this.db.prepare('DELETE FROM mail_bodies WHERE account_id = ? AND folder = ?').run(accountId, folder).changes
        : this.db.prepare('DELETE FROM mail_bodies WHERE account_id = ?').run(accountId).changes,
    )
  }

  getState(accountId: number, folder: string): SyncStateRow | undefined {
    return this.db.prepare('SELECT * FROM mail_sync_state WHERE account_id = ? AND folder = ?').get(accountId, folder) as SyncStateRow | undefined
  }

  listStates(): SyncStateRow[] {
    return this.db.prepare('SELECT * FROM mail_sync_state ORDER BY account_id ASC, folder ASC').all() as unknown as SyncStateRow[]
  }

  saveState(v: {
    accountId: number; folder: string; uidValidity: string; uidNext: number
    total: number; unseen: number; done: number; status: string; error: string; lastSyncAt: string | null; ms: number
  }): void {
    this.db.prepare(INSERT_STATE).run(v.accountId, v.folder, v.uidValidity, v.uidNext, v.total, v.unseen, v.done, v.status, v.error, v.lastSyncAt, v.ms)
  }

  markStatus(accountId: number, folder: string, status: string, error = ''): void {
    const cur = this.getState(accountId, folder)
    if (!cur) {
      this.db.prepare(
        'INSERT INTO mail_sync_state (account_id, folder, uid_validity, uid_next, total, unseen, done, status, error, last_sync_at, ms) VALUES (?, ?, ?, 0, 0, 0, 0, ?, ?, NULL, 0)',
      ).run(accountId, folder, '', status, error)
      return
    }
    this.db.prepare('UPDATE mail_sync_state SET status = ?, error = ? WHERE account_id = ? AND folder = ?').run(status, error, accountId, folder)
  }

  setProgress(accountId: number, folder: string, done: number, total: number): void {
    this.db.prepare('UPDATE mail_sync_state SET done = ?, total = ? WHERE account_id = ? AND folder = ?').run(done, total, accountId, folder)
  }

  purgeAccount(accountId: number): void {
    this.deleteBodies(accountId)
    this.db.prepare('DELETE FROM mail_sync_state WHERE account_id = ?').run(accountId)
    this.db.prepare('DELETE FROM mail_messages WHERE account_id = ?').run(accountId)
  }

  folderCounts(accountIds: number[], folder: string): Record<number, { unseen: number; total: number }> {
    const out: Record<number, { unseen: number; total: number }> = {}
    if (!accountIds.length) return out
    const rows = this.db.prepare(
      'SELECT account_id, unseen, total FROM mail_sync_state WHERE folder = ? AND account_id IN (' + placeholders(accountIds.length) + ')',
    ).all(folder, ...accountIds) as Array<{ account_id: number; unseen: number; total: number }>
    for (const r of rows) out[Number(r.account_id)] = { unseen: Number(r.unseen), total: Number(r.total) }
    return out
  }
}
