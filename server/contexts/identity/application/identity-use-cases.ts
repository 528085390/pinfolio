import {
  ConflictError,
  TooManyRequestsError,
  UnauthorizedError,
  ValidationError,
} from '../../../shared/domain/errors.js'
import { t } from '../../../i18n.js'
import { LoginLimiter } from '../domain/limiter.js'
import { assertPasswordPolicy, hashPassword, verifyPassword } from '../domain/password.js'
import type { IdentityRepository } from '../domain/repositories.js'
import { SESSION_TTL_MS, type ApiTokenRow, type CreatedApiToken, type CreatedSession, type SessionRow } from '../domain/session.js'

const PASSWORD_HASH_KEY = 'password_hash'

export type AuthState = {
  setupRequired: boolean
  authed: boolean
  demo: unknown
}

export type DeviceSessionView = SessionRow & { current: boolean }

export type IdentityUseCasesDeps = {
  repo: IdentityRepository
  limiter?: LoginLimiter
  getDemoInfo?: () => unknown
}

/** 身份上下文用例服务：编排口令策略、限流、会话生命周期与 API 令牌管理（零 Hono / SQLite 依赖）。 */
export class IdentityUseCases {
  private readonly repo: IdentityRepository
  private readonly limiter: LoginLimiter
  private readonly getDemoInfo: () => unknown

  constructor(deps: IdentityUseCasesDeps) {
    this.repo = deps.repo
    this.limiter = deps.limiter ?? new LoginLimiter()
    this.getDemoInfo = deps.getDemoInfo ?? (() => null)
  }

  getAuthState(sessionToken: string | undefined | null): AuthState {
    const hasPassword = Boolean(this.repo.getSetting(PASSWORD_HASH_KEY))
    const authed = sessionToken ? Boolean(this.repo.findValidSession(sessionToken)) : false
    return { setupRequired: !hasPassword, authed, demo: this.getDemoInfo() }
  }

  findCurrentSession(sessionToken: string | undefined | null): SessionRow | null {
    if (!sessionToken) return null
    return this.repo.findValidSession(sessionToken)
  }

  bootstrapPassword(envPassword: string | undefined): boolean {
    if (this.repo.getSetting(PASSWORD_HASH_KEY)) return false
    if (!envPassword) return false
    this.repo.setSetting(PASSWORD_HASH_KEY, hashPassword(envPassword))
    return true
  }

  setupPassword(password: string, meta: { ua: string; ip: string }): CreatedSession {
    if (this.repo.getSetting(PASSWORD_HASH_KEY)) {
      throw new ConflictError('already initialized')
    }
    const raw = String(password ?? '')
    assertPasswordPolicy(raw, t('密码至少 8 位'))
    this.repo.setSetting(PASSWORD_HASH_KEY, hashPassword(raw))
    return this.repo.createSession({ ua: meta.ua, ip: meta.ip })
  }

  login(password: string, meta: { ua: string; ip: string }): CreatedSession {
    const gate = this.limiter.check(meta.ip)
    if (!gate.allowed) {
      throw new TooManyRequestsError(t('尝试过于频繁，请稍后再试'), {
        retryAfterSeconds: gate.retryAfterMs / 1000,
      })
    }
    const stored = this.repo.getSetting(PASSWORD_HASH_KEY)
    if (!stored) {
      throw new ValidationError(t('尚未设置密码'))
    }
    if (!verifyPassword(String(password ?? ''), stored)) {
      this.limiter.fail(meta.ip)
      throw new UnauthorizedError(t('密码不对'))
    }
    this.limiter.succeed(meta.ip)
    return this.repo.createSession({ ua: meta.ua, ip: meta.ip })
  }

  logout(sessionToken: string | undefined | null): void {
    if (!sessionToken) return
    const s = this.repo.findValidSession(sessionToken)
    if (s) this.repo.deleteSession(s.id)
  }

  changePassword(session: SessionRow | null, current: string, next: string): void {
    if (!session) throw new UnauthorizedError('unauthorized')
    const stored = this.repo.getSetting(PASSWORD_HASH_KEY)
    if (!stored || !verifyPassword(String(current ?? ''), stored)) {
      throw new UnauthorizedError(t('当前密码不对'))
    }
    const nextPassword = String(next ?? '')
    assertPasswordPolicy(nextPassword, t('新密码至少 8 位'))
    this.repo.setSetting(PASSWORD_HASH_KEY, hashPassword(nextPassword))
    this.repo.deleteOtherSessions(session.id)
  }

  listApiTokens(session: SessionRow | null): ApiTokenRow[] {
    if (!session) throw new UnauthorizedError('unauthorized')
    return this.repo.listApiTokens()
  }

  createApiToken(session: SessionRow | null, rawName: string | undefined): CreatedApiToken {
    if (!session) throw new UnauthorizedError('unauthorized')
    const name = String(rawName ?? '').trim() || 'token'
    return this.repo.createApiToken(name)
  }

  revokeApiToken(session: SessionRow | null, id: string): void {
    if (!session) throw new UnauthorizedError('unauthorized')
    this.repo.deleteApiToken(id)
  }

  listDevices(session: SessionRow | null): DeviceSessionView[] {
    if (!session) throw new UnauthorizedError('unauthorized')
    return this.repo.listSessions().map((s) => ({ ...s, current: s.id === session.id }))
  }

  revokeDevice(session: SessionRow | null, id: string): void {
    if (!session) throw new UnauthorizedError('unauthorized')
    this.repo.deleteSession(id)
  }

  revokeOtherDevices(session: SessionRow | null): void {
    if (!session) throw new UnauthorizedError('unauthorized')
    this.repo.deleteOtherSessions(session.id)
  }

  resolveBearerToken(rawToken: string): string | null {
    const token = rawToken.trim()
    if (!token) return null
    return this.repo.findApiTokenByRawToken(token)
  }

  resolveAndTouchSession(rawToken: string, ip: string, now = Date.now()): SessionRow | null {
    const session = this.repo.findValidSession(rawToken, now)
    if (!session) return null
    this.repo.touchSession(session.id, now, SESSION_TTL_MS, ip)
    return session
  }
}
