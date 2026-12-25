import type { DatabaseSync } from 'node:sqlite'
import { nowIso } from '../../../db.js'
import { encryptText, isEncrypted, readSecret } from '../../../secrets/crypto.js'
import { loadKey } from '../../../secrets/key.js'
import type { MailAccountRepository, MailLocalReadRepository } from '../domain/repositories.js'
import type { MailAccountRow, NormalizedAccountInput, Security } from '../domain/types.js'

export class SqliteMailAccountRepository implements MailAccountRepository, MailLocalReadRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly dataDir: string,
  ) {}

  private key(): Buffer {
    return loadKey(this.dataDir)
  }

  private seal(pw: string): string {
    if (!pw || isEncrypted(pw)) return pw
    return encryptText(pw, this.key())
  }

  private open(row: MailAccountRow): MailAccountRow {
    if (!row || !row.password) return row
    try {
      return { ...row, password: readSecret(row.password, this.key()), passwordError: false }
    } catch (e) {
      console.error('[mail] 账号 ' + row.id + ' 的密码解密失败（主密钥可能变了）:', String(e))
      return { ...row, password: '', passwordError: true }
    }
  }

  listAccounts(includeDisabled = true): MailAccountRow[] {
    const sql = 'SELECT * FROM mail_accounts' + (includeDisabled ? '' : ' WHERE enabled = 1') + ' ORDER BY sort ASC, id ASC'
    return (this.db.prepare(sql).all() as unknown as MailAccountRow[]).map((r) => this.open(r))
  }

  getAccount(id: number): MailAccountRow | undefined {
    const row = this.db.prepare('SELECT * FROM mail_accounts WHERE id = ?').get(id) as MailAccountRow | undefined
    return row ? this.open(row) : undefined
  }

  createAccount(v: NormalizedAccountInput): MailAccountRow {
    const now = nowIso()
    const r = this.db.prepare(
      'INSERT INTO mail_accounts (label, email, host, port, username, password, security, proxy, enabled, sort, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(v.label, v.email, v.host, v.port, v.username, this.seal(v.password ?? ''), v.security, v.proxy ?? '', v.enabled, v.sort, now, now)
    return this.getAccount(Number(r.lastInsertRowid))!
  }

  updateAccount(id: number, v: Partial<NormalizedAccountInput>): MailAccountRow | undefined {
    const cur = this.getAccount(id)
    if (!cur) return undefined
    const next = {
      label: v.label ?? cur.label,
      email: v.email ?? cur.email,
      host: v.host ?? cur.host,
      port: v.port ?? cur.port,
      username: v.username ?? cur.username,
      password: v.password === undefined || v.password === '' ? cur.password : v.password,
      security: v.security ?? (cur.security as Security),
      proxy: v.proxy ?? cur.proxy,
      enabled: v.enabled ?? cur.enabled,
      sort: v.sort ?? cur.sort,
    }
    this.db.prepare(
      'UPDATE mail_accounts SET label = ?, email = ?, host = ?, port = ?, username = ?, password = ?, security = ?, proxy = ?, enabled = ?, sort = ?, updated_at = ? WHERE id = ?',
    ).run(next.label, next.email, next.host, next.port, next.username, this.seal(next.password), next.security, next.proxy, next.enabled, next.sort, nowIso(), id)
    return this.getAccount(id)
  }

  deleteAccount(id: number): boolean {
    const r = this.db.prepare('DELETE FROM mail_accounts WHERE id = ?').run(id)
    this.db.prepare('DELETE FROM mail_local_read WHERE account_id = ?').run(id)
    return Number(r.changes) > 0
  }

  localReadKeys(accountIds: number[], folder: string): Set<string> {
    const out = new Set<string>()
    if (!accountIds.length) return out
    const rows = this.db.prepare(
      'SELECT account_id, uid FROM mail_local_read WHERE folder = ? AND account_id IN (' + accountIds.map(() => '?').join(',') + ')',
    ).all(folder, ...accountIds) as Array<{ account_id: number; uid: number }>
    for (const r of rows) out.add(r.account_id + ':' + r.uid)
    return out
  }

  markLocalRead(accountId: number, folder: string, uid: number): void {
    this.db.prepare(
      'INSERT INTO mail_local_read (account_id, folder, uid, read_at) VALUES (?, ?, ?, ?) ON CONFLICT(account_id, folder, uid) DO UPDATE SET read_at = excluded.read_at',
    ).run(accountId, folder, uid, nowIso())
  }

  unmarkLocalRead(accountId: number, folder: string, uid: number): void {
    this.db.prepare('DELETE FROM mail_local_read WHERE account_id = ? AND folder = ? AND uid = ?').run(accountId, folder, uid)
  }

  clearLocalRead(accountId?: number): void {
    if (accountId === undefined) this.db.prepare('DELETE FROM mail_local_read').run()
    else this.db.prepare('DELETE FROM mail_local_read WHERE account_id = ?').run(accountId)
  }

  deleteLocalRead(accountId: number, folder: string, uids?: number[]): number {
    if (uids && !uids.length) return 0
    if (!uids) return Number(this.db.prepare('DELETE FROM mail_local_read WHERE account_id = ? AND folder = ?').run(accountId, folder).changes)
    let n = 0
    for (let i = 0; i < uids.length; i += 500) {
      const part = uids.slice(i, i + 500)
      n += Number(
        this.db.prepare(
          'DELETE FROM mail_local_read WHERE account_id = ? AND folder = ? AND uid IN (' + part.map(() => '?').join(',') + ')',
        ).run(accountId, folder, ...part).changes,
      )
    }
    return n
  }

  localReadCount(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM mail_local_read').get() as any)?.n ?? 0
  }
}
