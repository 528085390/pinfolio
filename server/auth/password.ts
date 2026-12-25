// 兼容门面：实现已收敛到 server/contexts/identity/domain/password.ts
export {
  MIN_PASSWORD_LENGTH,
  assertPasswordPolicy,
  hashPassword,
  verifyPassword,
} from '../contexts/identity/domain/password.js'
