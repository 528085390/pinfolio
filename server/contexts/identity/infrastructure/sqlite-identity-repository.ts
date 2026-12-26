import { randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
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

export { SESSION_TTL_MS, type SessionRow, type ApiTokenRow }

/** SQLite 身份仓储适配器（异步实现 IdentityRepository；同步 *Sync 方法供兼容函数式 API 与启动引导复用） */
export class SqliteIdentityRepository implements IdentityRepository {
  constructor(private readonly db: DatabaseSync) {}

  getSettingSync(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as any
    return row ? String(row.value) : null
  }

  setSettingSync(key: string, value: string): void {
    this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value)
  }

  deleteSettingSync(key: string): void {
    this.db.prepare('DELETE FROM settings WHERE key = ?').run(key)
  }

  createSessionSync(opts: { ua?: string; ip?: string; now?: number; ttlMs?: number } = {}): CreatedSession {
    const now = opts.now ?? Date.now()
    const ttl = opts.ttlMs ?? SESSION_TTL_MS
    const id = randomBytes(16).toString('hex')
    const token = newSessionToken()
    const created = new Date(now).toISOString()
    const expires = new Date(now + ttl).toISOString()
    this.db.prepare(
      'INSERT INTO sessions (id, token_hash, created_at, last_seen_at, expires_at, ua, ip) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(id, hashToken(token), created, created, expires, opts.ua ?? '', opts.ip ?? '')
    return { id, token, expiresAt: expires }
  }

  findValidSessionSync(token: string, now = Date.now()): SessionRow | null {
    const row = this.db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(hashToken(token)) as any
    if (!row) return null
    if (isSessionExpired(row.expires_at, now)) return null
    return {
      id: row.id, ua: row.ua, ip: row.ip,
      createdAt: row.created_at, lastSeenAt: row.last_seen_at, expiresAt: row.expires_at,
    }
  }

  /**
   * 滑动续期；同一会话 60 秒内不重复写 last_seen（返回 false 表示什么都没写）。
   * ip 变了要立刻写，让反代配好后设备列表自动纠正。
   */
  touchSessionSync(id: string, now = Date.now(), ttlMs = SESSION_TTL_MS, ip?: string): boolean {
    const row = this.db.prepare('SELECT last_seen_at, ip FROM sessions WHERE id = ?').get(id) as any
    if (!row) return false
    let wrote = false
    if (ip && ip !== row.ip) {
      this.db.prepare('UPDATE sessions SET ip = ? WHERE id = ?').run(ip, id)
      wrote = true
    }
    if (shouldTouchSession(row.last_seen_at, now)) {
      this.db.prepare('UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?')
        .run(new Date(now).toISOString(), new Date(now + ttlMs).toISOString(), id)
      wrote = true
    }
    return wrote
  }

  deleteSessionSync(id: string): void {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id)
  }

  deleteOtherSessionsSync(keepId: string): void {
    this.db.prepare('DELETE FROM sessions WHERE id <> ?').run(keepId)
  }

  deleteExpiredSessionsSync(now = Date.now()): number {
    const res = this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(new Date(now).toISOString())
    return Number(res.changes ?? 0)
  }

  listSessionsSync(now = Date.now()): SessionRow[] {
    const rows = this.db.prepare('SELECT * FROM sessions ORDER BY last_seen_at DESC').all() as any[]
    return rows
      .filter((r) => !isSessionExpired(r.expires_at, now))
      .map((r) => ({
        id: r.id, ua: r.ua, ip: r.ip,
        createdAt: r.created_at, lastSeenAt: r.last_seen_at, expiresAt: r.expires_at,
      }))
  }

  createApiTokenSync(name: string): CreatedApiToken {
    const id = randomBytes(16).toString('hex')
    const { token, hash } = newApiToken()
    this.db.prepare('INSERT INTO api_tokens (id, name, token_hash, created_at) VALUES (?, ?, ?, ?)')
      .run(id, name, hash, new Date().toISOString())
    return { id, name, token }
  }

  listApiTokensSync(): ApiTokenRow[] {
    const rows = this.db.prepare('SELECT id, name, created_at, last_used_at FROM api_tokens ORDER BY created_at DESC').all() as any[]
    return rows.map((r) => ({ id: r.id, name: r.name, createdAt: r.created_at, lastUsedAt: r.last_used_at ?? null }))
  }

  deleteApiTokenSync(id: string): void {
    this.db.prepare('DELETE FROM api_tokens WHERE id = ?').run(id)
  }

  findApiTokenByRawTokenSync(rawToken: string): string | null {
    const row = this.db.prepare('SELECT id FROM api_tokens WHERE token_hash = ?').get(hashToken(rawToken)) as any
    if (!row) return null
    this.db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(new Date().toISOString(), row.id)
    return String(row.id)
  }

  async getSetting(key: string): Promise<string | null> { return this.getSettingSync(key) }
  async getSettingForUpdate(key: string): Promise<string | null> { return this.getSettingSync(key) }
  async setSetting(key: string, value: string): Promise<void> { this.setSettingSync(key, value) }
  async initSettingIfAbsent(key: string, value: string): Promise<boolean> {
    const res = this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING')
      .run(key, value)
    return Number(res.changes ?? 0) > 0
  }
  async deleteSetting(key: string): Promise<void> { this.deleteSettingSync(key) }
  async createSession(opts: { ua?: string; ip?: string; now?: number; ttlMs?: number } = {}): Promise<CreatedSession> {
    return this.createSessionSync(opts)
  }
  async findValidSession(token: string, now = Date.now()): Promise<SessionRow | null> {
    return this.findValidSessionSync(token, now)
  }
  async touchSession(id: string, now = Date.now(), ttlMs = SESSION_TTL_MS, ip?: string): Promise<boolean> {
    return this.touchSessionSync(id, now, ttlMs, ip)
  }
  async deleteSession(id: string): Promise<void> { this.deleteSessionSync(id) }
  async deleteOtherSessions(keepId: string): Promise<void> { this.deleteOtherSessionsSync(keepId) }
  async deleteExpiredSessions(now = Date.now()): Promise<number> { return this.deleteExpiredSessionsSync(now) }
  async listSessions(now = Date.now()): Promise<SessionRow[]> { return this.listSessionsSync(now) }
  async createApiToken(name: string): Promise<CreatedApiToken> { return this.createApiTokenSync(name) }
  async listApiTokens(): Promise<ApiTokenRow[]> { return this.listApiTokensSync() }
  async deleteApiToken(id: string): Promise<void> { this.deleteApiTokenSync(id) }
  async findApiTokenByRawToken(rawToken: string): Promise<string | null> { return this.findApiTokenByRawTokenSync(rawToken) }
}

// ---- 兼容函数式 API（供现有调用方与单测继续直接传 db 同步调用）----
export function createSession(
  db: DatabaseSync,
  opts: { ua?: string; ip?: string; now?: number; ttlMs?: number } = {},
): CreatedSession {
  return new SqliteIdentityRepository(db).createSessionSync(opts)
}

export function findValidSession(db: DatabaseSync, token: string, now = Date.now()): SessionRow | null {
  return new SqliteIdentityRepository(db).findValidSessionSync(token, now)
}

export function touchSession(db: DatabaseSync, id: string, now = Date.now(), ttlMs = SESSION_TTL_MS, ip?: string): boolean {
  return new SqliteIdentityRepository(db).touchSessionSync(id, now, ttlMs, ip)
}

export function deleteSession(db: DatabaseSync, id: string): void {
  new SqliteIdentityRepository(db).deleteSessionSync(id)
}

export function deleteOtherSessions(db: DatabaseSync, keepId: string): void {
  new SqliteIdentityRepository(db).deleteOtherSessionsSync(keepId)
}

export function listSessions(db: DatabaseSync, now = Date.now()): SessionRow[] {
  return new SqliteIdentityRepository(db).listSessionsSync(now)
}

export function getSetting(db: DatabaseSync, key: string): string | null {
  return new SqliteIdentityRepository(db).getSettingSync(key)
}

export function setSetting(db: DatabaseSync, key: string, value: string): void {
  new SqliteIdentityRepository(db).setSettingSync(key, value)
}

export function deleteSetting(db: DatabaseSync, key: string): void {
  new SqliteIdentityRepository(db).deleteSettingSync(key)
}

export function createApiToken(db: DatabaseSync, name: string): CreatedApiToken {
  return new SqliteIdentityRepository(db).createApiTokenSync(name)
}

export function listApiTokens(db: DatabaseSync): ApiTokenRow[] {
  return new SqliteIdentityRepository(db).listApiTokensSync()
}

export function deleteApiToken(db: DatabaseSync, id: string): void {
  new SqliteIdentityRepository(db).deleteApiTokenSync(id)
}
