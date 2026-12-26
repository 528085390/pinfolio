import {
  ConflictError,
  TooManyRequestsError,
  UnauthorizedError,
  ValidationError,
} from '../../../shared/domain/errors.js'
import type { UnitOfWork } from '../../../shared/domain/unit-of-work.js'
import { t } from '../../../i18n.js'
import { LoginLimiter } from '../domain/limiter.js'
import { assertPasswordPolicy, hashPassword, verifyPassword } from '../domain/password.js'
import type { IdentityRepository } from '../domain/repositories.js'
import {
  SESSION_TTL_MS,
  type ApiTokenRow,
  type CreatedApiToken,
  type CreatedSession,
  type SessionRow,
} from '../domain/session.js'

const PASSWORD_HASH_KEY = 'password_hash'

export type AuthState = {
  setupRequired: boolean
  authed: boolean
  demo: unknown
}

export type DeviceSessionView = SessionRow & { current: boolean }

export type IdentityUseCasesDeps = {
  repo: IdentityRepository
  uow?: UnitOfWork
  limiter?: LoginLimiter
  getDemoInfo?: () => unknown
}

/** 身份上下文用例服务：编排口令策略、限流、会话生命周期与 API 令牌管理（零 Hono / SQLite / PG 依赖）。 */
export class IdentityUseCases {
  private readonly repo: IdentityRepository
  private readonly uow?: UnitOfWork
  private readonly limiter: LoginLimiter
  private readonly getDemoInfo: () => unknown

  constructor(deps: IdentityUseCasesDeps) {
    this.repo = deps.repo
    this.uow = deps.uow
    this.limiter = deps.limiter ?? new LoginLimiter()
    this.getDemoInfo = deps.getDemoInfo ?? (() => null)
  }

  private async runInTx<T>(fn: () => Promise<T>): Promise<T> {
    if (this.uow) return this.uow.withTransaction(() => fn())
    return fn()
  }

  async getAuthState(sessionToken: string | undefined | null): Promise<AuthState> {
    const hasPassword = Boolean(await this.repo.getSetting(PASSWORD_HASH_KEY))
    const authed = sessionToken ? Boolean(await this.repo.findValidSession(sessionToken)) : false
    return { setupRequired: !hasPassword, authed, demo: this.getDemoInfo() }
  }

  async findCurrentSession(sessionToken: string | undefined | null): Promise<SessionRow | null> {
    if (!sessionToken) return null
    return this.repo.findValidSession(sessionToken)
  }

  async bootstrapPassword(envPassword: string | undefined): Promise<boolean> {
    if (await this.repo.getSetting(PASSWORD_HASH_KEY)) return false
    if (!envPassword) return false
    await this.repo.setSetting(PASSWORD_HASH_KEY, hashPassword(envPassword))
    return true
  }

  async setupPassword(password: string, meta: { ua: string; ip: string }): Promise<CreatedSession> {
    return this.runInTx(async () => {
      if (await this.repo.getSetting(PASSWORD_HASH_KEY)) {
        throw new ConflictError('already initialized')
      }
      const raw = String(password ?? '')
      assertPasswordPolicy(raw, t('密码至少 8 位'))
      const hash = hashPassword(raw)
      if (this.repo.initSettingIfAbsent) {
        const inserted = await this.repo.initSettingIfAbsent(PASSWORD_HASH_KEY, hash)
        if (!inserted) throw new ConflictError('already initialized')
      } else {
        await this.repo.setSetting(PASSWORD_HASH_KEY, hash)
      }
      return this.repo.createSession({ ua: meta.ua, ip: meta.ip })
    })
  }

  async login(password: string, meta: { ua: string; ip: string }): Promise<CreatedSession> {
    const gate = this.limiter.check(meta.ip)
    if (!gate.allowed) {
      throw new TooManyRequestsError(t('尝试过于频繁，请稍后再试'), {
        retryAfterSeconds: gate.retryAfterMs / 1000,
      })
    }
    const stored = await this.repo.getSetting(PASSWORD_HASH_KEY)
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

  async logout(sessionToken: string | undefined | null): Promise<void> {
    if (!sessionToken) return
    const s = await this.repo.findValidSession(sessionToken)
    if (s) await this.repo.deleteSession(s.id)
  }

  async changePassword(session: SessionRow | null, current: string, next: string): Promise<void> {
    if (!session) throw new UnauthorizedError('unauthorized')
    await this.runInTx(async () => {
      const stored = this.repo.getSettingForUpdate
        ? await this.repo.getSettingForUpdate(PASSWORD_HASH_KEY)
        : await this.repo.getSetting(PASSWORD_HASH_KEY)
      if (!stored || !verifyPassword(String(current ?? ''), stored)) {
        throw new UnauthorizedError(t('当前密码不对'))
      }
      const nextPassword = String(next ?? '')
      assertPasswordPolicy(nextPassword, t('新密码至少 8 位'))
      await this.repo.setSetting(PASSWORD_HASH_KEY, hashPassword(nextPassword))
      await this.repo.deleteOtherSessions(session.id)
    })
  }

  async cleanupExpiredSessions(now = Date.now()): Promise<number> {
    return this.repo.deleteExpiredSessions(now)
  }

  async listApiTokens(session: SessionRow | null): Promise<ApiTokenRow[]> {
    if (!session) throw new UnauthorizedError('unauthorized')
    return this.repo.listApiTokens()
  }

  async createApiToken(session: SessionRow | null, rawName: string | undefined): Promise<CreatedApiToken> {
    if (!session) throw new UnauthorizedError('unauthorized')
    const name = String(rawName ?? '').trim() || 'token'
    return this.repo.createApiToken(name)
  }

  async revokeApiToken(session: SessionRow | null, id: string): Promise<void> {
    if (!session) throw new UnauthorizedError('unauthorized')
    await this.repo.deleteApiToken(id)
  }

  async listDevices(session: SessionRow | null): Promise<DeviceSessionView[]> {
    if (!session) throw new UnauthorizedError('unauthorized')
    const list = await this.repo.listSessions()
    return list.map((s) => ({ ...s, current: s.id === session.id }))
  }

  async revokeDevice(session: SessionRow | null, id: string): Promise<void> {
    if (!session) throw new UnauthorizedError('unauthorized')
    await this.repo.deleteSession(id)
  }

  async revokeOtherDevices(session: SessionRow | null): Promise<void> {
    if (!session) throw new UnauthorizedError('unauthorized')
    await this.repo.deleteOtherSessions(session.id)
  }

  async resolveBearerToken(rawToken: string): Promise<string | null> {
    const token = rawToken.trim()
    if (!token) return null
    return this.repo.findApiTokenByRawToken(token)
  }

  async resolveAndTouchSession(rawToken: string, ip: string, now = Date.now()): Promise<SessionRow | null> {
    const session = await this.repo.findValidSession(rawToken, now)
    if (!session) return null
    await this.repo.touchSession(session.id, now, SESSION_TTL_MS, ip)
    return session
  }
}
