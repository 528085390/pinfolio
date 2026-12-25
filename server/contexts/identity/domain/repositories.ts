import type { ApiTokenRow, CreatedApiToken, CreatedSession, SessionRow } from './session.js'

/** 身份上下文仓储端口（Domain 层只定义契约，不感知 SQLite） */
export interface IdentityRepository {
  getSetting(key: string): string | null
  setSetting(key: string, value: string): void
  deleteSetting(key: string): void

  createSession(opts?: { ua?: string; ip?: string; now?: number; ttlMs?: number }): CreatedSession
  findValidSession(token: string, now?: number): SessionRow | null
  touchSession(id: string, now?: number, ttlMs?: number, ip?: string): boolean
  deleteSession(id: string): void
  deleteOtherSessions(keepId: string): void
  listSessions(now?: number): SessionRow[]

  createApiToken(name: string): CreatedApiToken
  listApiTokens(): ApiTokenRow[]
  deleteApiToken(id: string): void
  findApiTokenByRawToken(rawToken: string): string | null
}
