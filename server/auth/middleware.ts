// 兼容门面：通过组合组装根创建注入后的认证中间件
import { db } from '../db.js'
import { IdentityUseCases } from '../contexts/identity/application/identity-use-cases.js'
import { SqliteIdentityRepository } from '../contexts/identity/infrastructure/sqlite-identity-repository.js'
import {
  COOKIE_NAME,
  clientIp,
  createAuthMiddleware,
  isHttps,
  isPublic,
  parseCookies,
  pickClientIp,
} from '../contexts/identity/interfaces/http/auth-middleware.js'

const defaultIdentity = new IdentityUseCases({ repo: new SqliteIdentityRepository(db) })
export const authMiddleware = createAuthMiddleware(defaultIdentity)

export { COOKIE_NAME, clientIp, isHttps, isPublic, parseCookies, pickClientIp }
