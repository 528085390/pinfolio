// 兼容门面：实现已收敛到 server/contexts/identity/interfaces/http/auth-middleware.ts
export {
  COOKIE_NAME,
  authMiddleware,
  clientIp,
  isHttps,
  isPublic,
  parseCookies,
  pickClientIp,
} from '../contexts/identity/interfaces/http/auth-middleware.js'
