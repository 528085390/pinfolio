import type { QueryExecutor, UnitOfWork } from '../../../shared/domain/unit-of-work.js'
import type { MailMessageRepository } from '../domain/repositories.js'
import type { Addr, MailAttachment, MailMessage, MailRow, SyncStateRow, UidFlag } from '../domain/types.js'

// PG 的 text 与 jsonb 都拒收 NUL；先清洗字符串再序列化，保留字面量反斜线。
const clean = (value: string) => value.replaceAll('\0', '')
const mailJson = (value: unknown) =>
  JSON.stringify(value, (_, v) => typeof v === 'string' ? clean(v) : v)

function toIsoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value.toISOString()
  const s = String(value)
  return s ? s : null
}

function toBigIntParam(value: number | string | bigint | null | undefined): string {
  if (value === null || value === undefined || value === '') return '0'
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'number') return Number.isFinite(value) ? String(Math.trunc(value)) : '0'
  const s = String(value).trim()
  if (!/^-?\d+$/.test(s)) return '0'
  return s
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback
  if (typeof value === 'string') {
    try { return JSON.parse(value) as T } catch { return fallback }
  }
  return value as T
}

function uidValidityToDomain(raw: unknown): string {
  if (raw === null || raw === undefined) return ''
  const s = String(raw).trim()
  return !s || s === '0' ? '' : s
}

function doneToBool(done: number, total: number): boolean {
  return total > 0 ? done >= total : done > 0
}

function doneToDomain(done: unknown, total: unknown): number {
  if (!done) return 0
  const t = Number(total ?? 0)
  return t > 0 ? t : 1
}

const UPSERT_MESSAGE_SQL = `INSERT INTO mail_messages
  (account_id, folder, uid, subject, from_name, from_addr, to_json, date, ts, snippet, unread, flagged, size, synced_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13, $14)
  ON CONFLICT (account_id, folder, uid) DO UPDATE SET
    subject = EXCLUDED.subject,
    from_name = EXCLUDED.from_name,
    from_addr = EXCLUDED.from_addr,
    to_json = EXCLUDED.to_json,
    date = EXCLUDED.date,
    ts = EXCLUDED.ts,
    snippet = EXCLUDED.snippet,
    unread = EXCLUDED.unread,
    flagged = EXCLUDED.flagged,
    size = EXCLUDED.size,
    synced_at = EXCLUDED.synced_at`

const UPSERT_BODY_SQL = `INSERT INTO mail_bodies
  (account_id, folder, uid, subject, from_json, to_json, cc_json, date, message_id, text, html, attachments_json, bytes, fetched_at)
  VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8, $9, $10, $11, $12::jsonb, $13, $14)
  ON CONFLICT (account_id, folder, uid) DO UPDATE SET
    subject = EXCLUDED.subject,
    from_json = EXCLUDED.from_json,
    to_json = EXCLUDED.to_json,
    cc_json = EXCLUDED.cc_json,
    date = EXCLUDED.date,
    message_id = EXCLUDED.message_id,
    text = EXCLUDED.text,
    html = EXCLUDED.html,
    attachments_json = EXCLUDED.attachments_json,
    bytes = EXCLUDED.bytes,
    fetched_at = EXCLUDED.fetched_at`

const UPSERT_STATE_SQL = `INSERT INTO mail_sync_state
  (account_id, folder, uid_validity, uid_next, total, unseen, done, status, error, last_sync_at, ms)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
  ON CONFLICT (account_id, folder) DO UPDATE SET
    uid_validity = EXCLUDED.uid_validity,
    uid_next = EXCLUDED.uid_next,
    total = EXCLUDED.total,
    unseen = EXCLUDED.unseen,
    done = EXCLUDED.done,
    status = EXCLUDED.status,
    error = EXCLUDED.error,
    last_sync_at = EXCLUDED.last_sync_at,
    ms = EXCLUDED.ms`

type DbMailMessageRow = {
  account_id: string | number
  folder: string
  uid: string | number
  subject: string
  from_name: string
  from_addr: string
  to_json: unknown
  date: string | null
  snippet: string
  unread: boolean
  flagged: boolean
  size: string | number
}

type DbMailBodyRow = {
  account_id: string | number
  folder: string
  uid: string | number
  subject: string
  from_json: unknown
  to_json: unknown
  cc_json: unknown
  date: string | null
  message_id: string | null
  text: string
  html: string | null
  attachments_json: unknown
}

type DbSyncStateRow = {
  account_id: string | number
  folder: string
  uid_validity: string | number
  uid_next: string | number
  total: number
  unseen: number
  done: boolean
  status: string
  error: string
  last_sync_at: Date | string | null
  ms: string | number
}

function mapMessageRow(r: DbMailMessageRow): MailRow {
  const from: Addr | null = r.from_addr || r.from_name ? { name: r.from_name, address: r.from_addr } : null
  return {
    accountId: Number(r.account_id),
    folder: String(r.folder),
    uid: Number(r.uid),
    subject: String(r.subject ?? ''),
    from,
    to: parseJson<Addr[]>(r.to_json, []),
    date: r.date ?? null,
    snippet: String(r.snippet ?? ''),
    unread: Boolean(r.unread),
    flagged: Boolean(r.flagged),
    size: Number(r.size ?? 0),
  }
}

function mapSyncStateRow(r: DbSyncStateRow): SyncStateRow {
  return {
    account_id: Number(r.account_id),
    folder: String(r.folder),
    uid_validity: uidValidityToDomain(r.uid_validity),
    uid_next: Number(r.uid_next ?? 0),
    total: Number(r.total ?? 0),
    unseen: Number(r.unseen ?? 0),
    done: doneToDomain(r.done, r.total),
    status: String(r.status ?? 'idle'),
    error: String(r.error ?? ''),
    last_sync_at: toIsoOrNull(r.last_sync_at),
    ms: Number(r.ms ?? 0),
  }
}

/**
 * PostgreSQL 17 邮件消息、正文缓存与同步状态仓储适配器。
 * - uid / uid_validity / uid_next / ts / size / bytes / ms 统一按 BIGINT 处理，避免 > 2^31 溢出；
 * - commitBatch 将一批邮件头与同步进度置于同一短 UnitOfWork 事务内提交，严禁在 IMAP 等待期持有事务；
 * - resetFolder 在 UIDVALIDITY 变更时于同一短事务内原子清空 4 张子表对应文件夹数据；
 * - 单事务内所有查询严格顺序 await，规避 pg@9 并发告警。
 */
export class PgMailRepo implements MailMessageRepository {
  constructor(
    private readonly db: QueryExecutor,
    private readonly uow: UnitOfWork,
    private readonly nowIso: () => string = () => new Date().toISOString(),
  ) {}

  private async upsertRowsOn(
    tx: QueryExecutor,
    accountId: number,
    folder: string,
    rows: MailRow[],
  ): Promise<void> {
    const at = this.nowIso()
    const acct = toBigIntParam(accountId)
    for (const r of rows) {
      const parsedTs = r.date ? Date.parse(r.date) : 0
      const ts = Number.isFinite(parsedTs) ? Math.trunc(parsedTs) : 0
      await tx.query(UPSERT_MESSAGE_SQL, [
        acct,
        folder,
        toBigIntParam(r.uid),
        clean(r.subject),
        clean(r.from?.name ?? ''),
        clean(r.from?.address ?? ''),
        mailJson(r.to ?? []),
        r.date == null ? null : clean(r.date),
        toBigIntParam(ts),
        clean(r.snippet),
        Boolean(r.unread),
        Boolean(r.flagged),
        toBigIntParam(Math.max(0, Number(r.size ?? 0))),
        at,
      ])
    }
  }

  async insertRows(accountId: number, folder: string, rows: MailRow[]): Promise<number> {
    if (!rows.length) return 0
    await this.uow.withTransaction(async (tx) => {
      await this.upsertRowsOn(tx, accountId, folder, rows)
    })
    return rows.length
  }

  async commitBatch(
    accountId: number,
    folder: string,
    rows: MailRow[],
    done: number,
    total: number,
  ): Promise<void> {
    await this.uow.withTransaction(async (tx) => {
      if (rows.length) {
        await this.upsertRowsOn(tx, accountId, folder, rows)
      }
      const acct = toBigIntParam(accountId)
      const doneBool = doneToBool(done, total)
      const res = await tx.query(
        'UPDATE mail_sync_state SET done = $1, total = $2 WHERE account_id = $3 AND folder = $4',
        [doneBool, Math.max(0, Math.trunc(total)), acct, folder],
      )
      if ((res.rowCount ?? 0) === 0) {
        await tx.query(
          `INSERT INTO mail_sync_state
             (account_id, folder, uid_validity, uid_next, total, unseen, done, status, error, last_sync_at, ms)
           VALUES ($1, $2, 0, 0, $3, 0, $4, 'syncing', '', NULL, 0)
           ON CONFLICT (account_id, folder) DO UPDATE SET done = EXCLUDED.done, total = EXCLUDED.total`,
          [acct, folder, Math.max(0, Math.trunc(total)), doneBool],
        )
      }
    })
  }

  async resetFolder(accountId: number, folder: string): Promise<void> {
    const acct = toBigIntParam(accountId)
    await this.uow.withTransaction(async (tx) => {
      await tx.query('DELETE FROM mail_messages WHERE account_id = $1 AND folder = $2', [acct, folder])
      await tx.query('DELETE FROM mail_bodies WHERE account_id = $1 AND folder = $2', [acct, folder])
      await tx.query('DELETE FROM mail_local_read WHERE account_id = $1 AND folder = $2', [acct, folder])
      await tx.query('DELETE FROM mail_sync_state WHERE account_id = $1 AND folder = $2', [acct, folder])
    })
  }

  async deleteRows(accountId: number, folder: string, uids?: number[]): Promise<number> {
    if (uids && !uids.length) return 0
    if (!uids) {
      const res = await this.db.query(
        'DELETE FROM mail_messages WHERE account_id = $1 AND folder = $2',
        [toBigIntParam(accountId), folder],
      )
      return res.rowCount ?? 0
    }
    const res = await this.db.query(
      'DELETE FROM mail_messages WHERE account_id = $1 AND folder = $2 AND uid = ANY($3::bigint[])',
      [toBigIntParam(accountId), folder, uids.map((u) => toBigIntParam(u))],
    )
    return res.rowCount ?? 0
  }

  async uidFlags(accountId: number, folder: string): Promise<UidFlag[]> {
    const res = await this.db.query<{ uid: string | number; unread: boolean }>(
      'SELECT uid, unread FROM mail_messages WHERE account_id = $1 AND folder = $2',
      [toBigIntParam(accountId), folder],
    )
    return res.rows.map((r) => ({ uid: Number(r.uid), unread: r.unread ? 1 : 0 }))
  }

  async applyFlags(accountId: number, folder: string, changes: UidFlag[]): Promise<number> {
    if (!changes.length) return 0
    const acct = toBigIntParam(accountId)
    await this.uow.withTransaction(async (tx) => {
      for (const c of changes) {
        await tx.query(
          'UPDATE mail_messages SET unread = $1 WHERE account_id = $2 AND folder = $3 AND uid = $4',
          [Number(c.unread) === 1, acct, folder, toBigIntParam(c.uid)],
        )
      }
    })
    return changes.length
  }

  async hasMessage(accountId: number, folder: string, uid: number): Promise<boolean> {
    const res = await this.db.query(
      'SELECT 1 FROM mail_messages WHERE account_id = $1 AND folder = $2 AND uid = $3 LIMIT 1',
      [toBigIntParam(accountId), folder, toBigIntParam(uid)],
    )
    return res.rows.length > 0
  }

  async countRows(accountId: number, folder: string): Promise<number> {
    const res = await this.db.query<{ n: string | number }>(
      'SELECT COUNT(*) AS n FROM mail_messages WHERE account_id = $1 AND folder = $2',
      [toBigIntParam(accountId), folder],
    )
    return Number(res.rows[0]?.n ?? 0)
  }

  async pageRows(
    accountIds: number[],
    folder: string,
    offset: number,
    limit: number,
  ): Promise<{ items: MailRow[]; total: number }> {
    if (!accountIds.length) return { items: [], total: 0 }
    const idsParam = accountIds.map((id) => toBigIntParam(id))
    const rowsRes = await this.db.query<DbMailMessageRow>(
      `SELECT account_id, folder, uid, subject, from_name, from_addr, to_json, date, snippet, unread, flagged, size
       FROM mail_messages
       WHERE folder = $1 AND account_id = ANY($2::bigint[])
       ORDER BY ts DESC, uid DESC, account_id ASC
       LIMIT $3 OFFSET $4`,
      [folder, idsParam, Math.max(0, Math.trunc(limit)), Math.max(0, Math.trunc(offset))],
    )
    const countRes = await this.db.query<{ n: string | number }>(
      'SELECT COUNT(*) AS n FROM mail_messages WHERE folder = $1 AND account_id = ANY($2::bigint[])',
      [folder, idsParam],
    )
    return {
      items: rowsRes.rows.map(mapMessageRow),
      total: Number(countRes.rows[0]?.n ?? 0),
    }
  }

  async putBody(message: MailMessage): Promise<void> {
    const text = clean(message.text)
    await this.db.query(UPSERT_BODY_SQL, [
      toBigIntParam(message.accountId),
      message.folder,
      toBigIntParam(message.uid),
      clean(message.subject),
      mailJson(message.from),
      mailJson(message.to ?? []),
      mailJson(message.cc ?? []),
      message.date == null ? null : clean(message.date),
      message.messageId == null ? null : clean(message.messageId),
      text,
      message.html == null ? null : clean(message.html),
      mailJson(message.attachments ?? []),
      toBigIntParam(Buffer.byteLength(text, 'utf8')),
      this.nowIso(),
    ])
  }

  async getBody(accountId: number, folder: string, uid: number): Promise<MailMessage | undefined> {
    const res = await this.db.query<DbMailBodyRow>(
      'SELECT * FROM mail_bodies WHERE account_id = $1 AND folder = $2 AND uid = $3',
      [toBigIntParam(accountId), folder, toBigIntParam(uid)],
    )
    const r = res.rows[0]
    if (!r) return undefined
    return {
      accountId: Number(r.account_id),
      folder: String(r.folder),
      uid: Number(r.uid),
      subject: String(r.subject ?? ''),
      from: parseJson<Addr | null>(r.from_json, null),
      to: parseJson<Addr[]>(r.to_json, []),
      cc: parseJson<Addr[]>(r.cc_json, []),
      date: r.date ?? null,
      messageId: r.message_id ?? null,
      text: String(r.text ?? ''),
      html: r.html ?? null,
      attachments: parseJson<MailAttachment[]>(r.attachments_json, []),
    }
  }

  async deleteBodies(accountId: number, folder?: string, uids?: number[]): Promise<number> {
    if (uids && !uids.length) return 0
    const acct = toBigIntParam(accountId)
    if (uids && folder !== undefined) {
      const res = await this.db.query(
        'DELETE FROM mail_bodies WHERE account_id = $1 AND folder = $2 AND uid = ANY($3::bigint[])',
        [acct, folder, uids.map((u) => toBigIntParam(u))],
      )
      return res.rowCount ?? 0
    }
    if (folder !== undefined) {
      const res = await this.db.query(
        'DELETE FROM mail_bodies WHERE account_id = $1 AND folder = $2',
        [acct, folder],
      )
      return res.rowCount ?? 0
    }
    const res = await this.db.query('DELETE FROM mail_bodies WHERE account_id = $1', [acct])
    return res.rowCount ?? 0
  }

  async getState(accountId: number, folder: string): Promise<SyncStateRow | undefined> {
    const res = await this.db.query<DbSyncStateRow>(
      'SELECT * FROM mail_sync_state WHERE account_id = $1 AND folder = $2',
      [toBigIntParam(accountId), folder],
    )
    const row = res.rows[0]
    return row ? mapSyncStateRow(row) : undefined
  }

  async listStates(): Promise<SyncStateRow[]> {
    const res = await this.db.query<DbSyncStateRow>(
      'SELECT * FROM mail_sync_state ORDER BY account_id ASC, folder ASC',
    )
    return res.rows.map(mapSyncStateRow)
  }

  async saveState(v: {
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
  }): Promise<void> {
    await this.db.query(UPSERT_STATE_SQL, [
      toBigIntParam(v.accountId),
      v.folder,
      toBigIntParam(v.uidValidity),
      toBigIntParam(v.uidNext),
      Math.max(0, Math.trunc(v.total)),
      Math.max(0, Math.trunc(v.unseen)),
      doneToBool(v.done, v.total),
      v.status,
      v.error,
      v.lastSyncAt,
      toBigIntParam(Math.max(0, Math.trunc(v.ms))),
    ])
  }

  async markStatus(accountId: number, folder: string, status: string, error = ''): Promise<void> {
    const acct = toBigIntParam(accountId)
    await this.db.query(
      `INSERT INTO mail_sync_state
         (account_id, folder, uid_validity, uid_next, total, unseen, done, status, error, last_sync_at, ms)
       VALUES ($1, $2, 0, 0, 0, 0, FALSE, $3, $4, NULL, 0)
       ON CONFLICT (account_id, folder) DO UPDATE SET
         status = EXCLUDED.status,
         error = EXCLUDED.error`,
      [acct, folder, status, error],
    )
  }

  async setProgress(accountId: number, folder: string, done: number, total: number): Promise<void> {
    await this.db.query(
      'UPDATE mail_sync_state SET done = $1, total = $2 WHERE account_id = $3 AND folder = $4',
      [doneToBool(done, total), Math.max(0, Math.trunc(total)), toBigIntParam(accountId), folder],
    )
  }

  async purgeAccount(accountId: number): Promise<void> {
    const acct = toBigIntParam(accountId)
    await this.uow.withTransaction(async (tx) => {
      await tx.query('DELETE FROM mail_bodies WHERE account_id = $1', [acct])
      await tx.query('DELETE FROM mail_sync_state WHERE account_id = $1', [acct])
      await tx.query('DELETE FROM mail_messages WHERE account_id = $1', [acct])
    })
  }

  async folderCounts(accountIds: number[], folder: string): Promise<Record<number, { unseen: number; total: number }>> {
    const out: Record<number, { unseen: number; total: number }> = {}
    if (!accountIds.length) return out
    const res = await this.db.query<{ account_id: string | number; unseen: number; total: number }>(
      'SELECT account_id, unseen, total FROM mail_sync_state WHERE folder = $1 AND account_id = ANY($2::bigint[])',
      [folder, accountIds.map((id) => toBigIntParam(id))],
    )
    for (const r of res.rows) {
      out[Number(r.account_id)] = { unseen: Number(r.unseen ?? 0), total: Number(r.total ?? 0) }
    }
    return out
  }
}
