import { encryptText, isEncrypted, readSecret, redactSecrets } from '../../../secrets/crypto.js'
import type { QueryExecutor } from '../../../shared/domain/unit-of-work.js'
import type { MailAccountRepository, MailLocalReadRepository } from '../domain/repositories.js'
import type { MailAccountRow, NormalizedAccountInput, Security } from '../domain/types.js'

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString()
  return String(value ?? '')
}

function toBigIntParam(value: number | string | bigint): string {
  if (typeof value === 'bigint') return value.toString()
  const n = typeof value === 'number' ? Math.trunc(value) : Number.parseInt(String(value), 10)
  if (!Number.isFinite(n)) return '0'
  return String(n)
}

type DbMailAccountRow = {
  id: string | number
  label: string
  email: string
  host: string
  port: number
  username: string
  password: string
  security: string
  proxy: string
  enabled: boolean
  sort: number
  created_at: Date | string
  updated_at: Date | string
}

/**
 * PostgreSQL 17 邮件账号与本地已读仓储适配器。
 * - password 与 proxy 统一使用 enc:v1:（AES-256-GCM）静态加密落库；
 * - deleteAccount 依赖外键 ON DELETE CASCADE 自动级联清理 mail_messages / mail_bodies / mail_local_read / mail_sync_state；
 * - 全部 SQL 参数化，兼容单事务内顺序查询。
 */
export class PgMailAccountRepository implements MailAccountRepository, MailLocalReadRepository {
  constructor(
    private readonly db: QueryExecutor,
    private readonly getKey: () => Buffer,
    private readonly nowIso: () => string = () => new Date().toISOString(),
  ) {}

  private seal(plain: string): string {
    if (!plain || isEncrypted(plain)) return plain
    return encryptText(plain, this.getKey())
  }

  private open(row: DbMailAccountRow): MailAccountRow {
    const base: MailAccountRow = {
      id: Number(row.id),
      label: String(row.label ?? ''),
      email: String(row.email ?? ''),
      host: String(row.host ?? ''),
      port: Number(row.port ?? 993),
      username: String(row.username ?? ''),
      password: String(row.password ?? ''),
      security: String(row.security ?? 'ssl'),
      proxy: String(row.proxy ?? ''),
      enabled: row.enabled ? 1 : 0,
      sort: Number(row.sort ?? 0),
      created_at: toIso(row.created_at),
      updated_at: toIso(row.updated_at),
      passwordError: false,
    }
    if (base.proxy) {
      try {
        base.proxy = readSecret(base.proxy, this.getKey())
      } catch (err) {
        console.error(`[mail] 账号 ${base.id} 的代理配置解密失败:`, redactSecrets(err))
        base.proxy = ''
      }
    }
    if (base.password) {
      try {
        base.password = readSecret(base.password, this.getKey())
      } catch (err) {
        console.error(`[mail] 账号 ${base.id} 的密码解密失败（主密钥可能变了）:`, redactSecrets(err))
        base.password = ''
        base.passwordError = true
      }
    }
    return base
  }

  async listAccounts(includeDisabled = true): Promise<MailAccountRow[]> {
    const sql = includeDisabled
      ? 'SELECT * FROM mail_accounts ORDER BY sort ASC, id ASC'
      : 'SELECT * FROM mail_accounts WHERE enabled = TRUE ORDER BY sort ASC, id ASC'
    const res = await this.db.query<DbMailAccountRow>(sql)
    return res.rows.map((r) => this.open(r))
  }

  async getAccount(id: number): Promise<MailAccountRow | undefined> {
    const res = await this.db.query<DbMailAccountRow>(
      'SELECT * FROM mail_accounts WHERE id = $1',
      [toBigIntParam(id)],
    )
    const row = res.rows[0]
    return row ? this.open(row) : undefined
  }

  async createAccount(v: NormalizedAccountInput): Promise<MailAccountRow> {
    const now = this.nowIso()
    const res = await this.db.query<DbMailAccountRow>(
      `INSERT INTO mail_accounts (
         label, email, host, port, username, password, security, proxy, enabled, sort, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING *`,
      [
        v.label,
        v.email,
        v.host,
        v.port,
        v.username,
        this.seal(v.password ?? ''),
        v.security,
        this.seal(v.proxy ?? ''),
        v.enabled === 1,
        v.sort,
        now,
        now,
      ],
    )
    return this.open(res.rows[0]!)
  }

  async updateAccount(id: number, v: Partial<NormalizedAccountInput>): Promise<MailAccountRow | undefined> {
    const cur = await this.getAccount(id)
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
    const res = await this.db.query<DbMailAccountRow>(
      `UPDATE mail_accounts
       SET label = $1, email = $2, host = $3, port = $4, username = $5, password = $6,
           security = $7, proxy = $8, enabled = $9, sort = $10, updated_at = $11
       WHERE id = $12
       RETURNING *`,
      [
        next.label,
        next.email,
        next.host,
        next.port,
        next.username,
        this.seal(next.password),
        next.security,
        this.seal(next.proxy),
        next.enabled === 1,
        next.sort,
        this.nowIso(),
        toBigIntParam(id),
      ],
    )
    const row = res.rows[0]
    return row ? this.open(row) : undefined
  }

  async deleteAccount(id: number): Promise<boolean> {
    // 依赖外键 ON DELETE CASCADE 自动级联清理 mail_local_read / mail_messages / mail_bodies / mail_sync_state
    const res = await this.db.query('DELETE FROM mail_accounts WHERE id = $1', [toBigIntParam(id)])
    return (res.rowCount ?? 0) > 0
  }

  async localReadKeys(accountIds: number[], folder: string): Promise<Set<string>> {
    const out = new Set<string>()
    if (!accountIds.length) return out
    const res = await this.db.query<{ account_id: string | number; uid: string | number }>(
      'SELECT account_id, uid FROM mail_local_read WHERE folder = $1 AND account_id = ANY($2::bigint[])',
      [folder, accountIds.map((id) => toBigIntParam(id))],
    )
    for (const r of res.rows) out.add(`${Number(r.account_id)}:${Number(r.uid)}`)
    return out
  }

  async markLocalRead(accountId: number, folder: string, uid: number): Promise<void> {
    await this.db.query(
      `INSERT INTO mail_local_read (account_id, folder, uid, read_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (account_id, folder, uid) DO UPDATE SET read_at = EXCLUDED.read_at`,
      [toBigIntParam(accountId), folder, toBigIntParam(uid), this.nowIso()],
    )
  }

  async unmarkLocalRead(accountId: number, folder: string, uid: number): Promise<void> {
    await this.db.query(
      'DELETE FROM mail_local_read WHERE account_id = $1 AND folder = $2 AND uid = $3',
      [toBigIntParam(accountId), folder, toBigIntParam(uid)],
    )
  }

  async clearLocalRead(accountId?: number): Promise<void> {
    if (accountId === undefined) {
      await this.db.query('DELETE FROM mail_local_read')
      return
    }
    await this.db.query('DELETE FROM mail_local_read WHERE account_id = $1', [toBigIntParam(accountId)])
  }

  async deleteLocalRead(accountId: number, folder: string, uids?: number[]): Promise<number> {
    if (uids && !uids.length) return 0
    if (!uids) {
      const res = await this.db.query(
        'DELETE FROM mail_local_read WHERE account_id = $1 AND folder = $2',
        [toBigIntParam(accountId), folder],
      )
      return res.rowCount ?? 0
    }
    const res = await this.db.query(
      'DELETE FROM mail_local_read WHERE account_id = $1 AND folder = $2 AND uid = ANY($3::bigint[])',
      [toBigIntParam(accountId), folder, uids.map((u) => toBigIntParam(u))],
    )
    return res.rowCount ?? 0
  }

  async localReadCount(): Promise<number> {
    const res = await this.db.query<{ n: string | number }>('SELECT COUNT(*) AS n FROM mail_local_read')
    return Number(res.rows[0]?.n ?? 0)
  }
}
