import { randomBytes } from 'node:crypto'
import type { QueryExecutor } from '../../../shared/domain/unit-of-work.js'
import type { IdentityRepository } from '../domain/repositories.js'
import {
  isSessionExpired,
  SESSION_TTL_MS,
  shouldTouchSession,
  type ApiTokenRow,
  type CreatedApiToken,
  type CreatedSession,
  type SessionRow,
} from '../domain/session.js'
import { hashToken, newApiToken, newSessionToken } from '../domain/tokens.js'

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString()
  return String(value)
}

function toIsoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null
  return toIso(value)
}

/**
 * PostgreSQL 17 身份仓储适配器。
 * 接收 QueryExecutor（通常为 PgUnitOfWork 实例），自动参与当前 AsyncLocalStorage 事务。
 */
export class PgIdentityRepository implements IdentityRepository {
  constructor(private readonly db: QueryExecutor) {}

  async getSetting(key: string): Promise<string | null> {
    const res = await this.db.query<{ value: string }>(
      'SELECT value FROM settings WHERE key = $1',
      [key],
    )
    const row = res.rows[0]
    return row ? String(row.value) : null
  }

  async getSettingForUpdate(key: string): Promise<string | null> {
    const res = await this.db.query<{ value: string }>(
      'SELECT value FROM settings WHERE key = $1 FOR UPDATE',
      [key],
    )
    const row = res.rows[0]
    return row ? String(row.value) : null
  }

  async setSetting(key: string, value: string): Promise<void> {
    await this.db.query(
      `INSERT INTO settings (key, value)
       VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [key, value],
    )
  }

  async initSettingIfAbsent(key: string, value: string): Promise<boolean> {
    const res = await this.db.query<{ key: string }>(
      `INSERT INTO settings (key, value)
       VALUES ($1, $2)
       ON CONFLICT (key) DO NOTHING
       RETURNING key`,
      [key, value],
    )
    return (res.rowCount ?? res.rows.length) > 0
  }

  async deleteSetting(key: string): Promise<void> {
    await this.db.query('DELETE FROM settings WHERE key = $1', [key])
  }

  async createSession(
    opts: { ua?: string; ip?: string; now?: number; ttlMs?: number } = {},
  ): Promise<CreatedSession> {
    const now = opts.now ?? Date.now()
    const ttl = opts.ttlMs ?? SESSION_TTL_MS
    const id = randomBytes(16).toString('hex')
    const token = newSessionToken()
    const created = new Date(now).toISOString()
    const expires = new Date(now + ttl).toISOString()
    await this.db.query(
      `INSERT INTO sessions (id, token_hash, created_at, last_seen_at, expires_at, ua, ip)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, hashToken(token), created, created, expires, opts.ua ?? '', opts.ip ?? ''],
    )
    return { id, token, expiresAt: expires }
  }

  async findValidSession(token: string, now = Date.now()): Promise<SessionRow | null> {
    const res = await this.db.query<{
      id: string
      ua: string
      ip: string
      created_at: Date | string
      last_seen_at: Date | string
      expires_at: Date | string
    }>(
      `SELECT id, ua, ip, created_at, last_seen_at, expires_at
       FROM sessions
       WHERE token_hash = $1`,
      [hashToken(token)],
    )
    const row = res.rows[0]
    if (!row) return null
    const expiresAt = toIso(row.expires_at)
    if (isSessionExpired(expiresAt, now)) return null
    return {
      id: row.id,
      ua: row.ua,
      ip: row.ip,
      createdAt: toIso(row.created_at),
      lastSeenAt: toIso(row.last_seen_at),
      expiresAt,
    }
  }

  async touchSession(
    id: string,
    now = Date.now(),
    ttlMs = SESSION_TTL_MS,
    ip?: string,
  ): Promise<boolean> {
    const res = await this.db.query<{ last_seen_at: Date | string; ip: string }>(
      'SELECT last_seen_at, ip FROM sessions WHERE id = $1',
      [id],
    )
    const row = res.rows[0]
    if (!row) return false
    let wrote = false
    if (ip && ip !== row.ip) {
      await this.db.query('UPDATE sessions SET ip = $1 WHERE id = $2', [ip, id])
      wrote = true
    }
    if (shouldTouchSession(toIso(row.last_seen_at), now)) {
      await this.db.query(
        'UPDATE sessions SET last_seen_at = $1, expires_at = $2 WHERE id = $3',
        [new Date(now).toISOString(), new Date(now + ttlMs).toISOString(), id],
      )
      wrote = true
    }
    return wrote
  }

  async deleteSession(id: string): Promise<void> {
    await this.db.query('DELETE FROM sessions WHERE id = $1', [id])
  }

  async deleteOtherSessions(keepId: string): Promise<void> {
    await this.db.query('DELETE FROM sessions WHERE id <> $1', [keepId])
  }

  async deleteExpiredSessions(now = Date.now()): Promise<number> {
    const res = await this.db.query(
      'DELETE FROM sessions WHERE expires_at <= $1',
      [new Date(now).toISOString()],
    )
    return res.rowCount ?? 0
  }

  async listSessions(now = Date.now()): Promise<SessionRow[]> {
    const res = await this.db.query<{
      id: string
      ua: string
      ip: string
      created_at: Date | string
      last_seen_at: Date | string
      expires_at: Date | string
    }>(
      `SELECT id, ua, ip, created_at, last_seen_at, expires_at
       FROM sessions
       WHERE expires_at > $1
       ORDER BY last_seen_at DESC`,
      [new Date(now).toISOString()],
    )
    return res.rows.map((r) => ({
      id: r.id,
      ua: r.ua,
      ip: r.ip,
      createdAt: toIso(r.created_at),
      lastSeenAt: toIso(r.last_seen_at),
      expiresAt: toIso(r.expires_at),
    }))
  }

  async createApiToken(name: string): Promise<CreatedApiToken> {
    const id = randomBytes(16).toString('hex')
    const { token, hash } = newApiToken()
    await this.db.query(
      'INSERT INTO api_tokens (id, name, token_hash, created_at) VALUES ($1, $2, $3, $4)',
      [id, name, hash, new Date().toISOString()],
    )
    return { id, name, token }
  }

  async listApiTokens(): Promise<ApiTokenRow[]> {
    const res = await this.db.query<{
      id: string
      name: string
      created_at: Date | string
      last_used_at: Date | string | null
    }>(
      'SELECT id, name, created_at, last_used_at FROM api_tokens ORDER BY created_at DESC',
    )
    return res.rows.map((r) => ({
      id: r.id,
      name: r.name,
      createdAt: toIso(r.created_at),
      lastUsedAt: toIsoOrNull(r.last_used_at),
    }))
  }

  async deleteApiToken(id: string): Promise<void> {
    await this.db.query('DELETE FROM api_tokens WHERE id = $1', [id])
  }

  async findApiTokenByRawToken(rawToken: string): Promise<string | null> {
    const res = await this.db.query<{ id: string }>(
      `UPDATE api_tokens
       SET last_used_at = $1
       WHERE token_hash = $2
       RETURNING id`,
      [new Date().toISOString(), hashToken(rawToken)],
    )
    const row = res.rows[0]
    return row ? String(row.id) : null
  }
}
