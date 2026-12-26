import type { ApiTokenRow, CreatedApiToken, CreatedSession, SessionRow } from './session.js'

/** 身份上下文仓储端口（Domain 层只定义契约，不感知 SQLite / PostgreSQL） */
export interface IdentityRepository {
  getSetting(key: string): Promise<string | null>
  getSettingForUpdate?(key: string): Promise<string | null>
  setSetting(key: string, value: string): Promise<void>
  initSettingIfAbsent?(key: string, value: string): Promise<boolean>
  deleteSetting(key: string): Promise<void>

  createSession(opts?: { ua?: string; ip?: string; now?: number; ttlMs?: number }): Promise<CreatedSession>
  findValidSession(token: string, now?: number): Promise<SessionRow | null>
  touchSession(id: string, now?: number, ttlMs?: number, ip?: string): Promise<boolean>
  deleteSession(id: string): Promise<void>
  deleteOtherSessions(keepId: string): Promise<void>
  deleteExpiredSessions(now?: number): Promise<number>
  listSessions(now?: number): Promise<SessionRow[]>

  createApiToken(name: string): Promise<CreatedApiToken>
  listApiTokens(): Promise<ApiTokenRow[]>
  deleteApiToken(id: string): Promise<void>
  findApiTokenByRawToken(rawToken: string): Promise<string | null>
}
