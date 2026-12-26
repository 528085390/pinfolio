import type { DatabaseSync } from 'node:sqlite'
import { hashPassword } from '../domain/password.js'
import { SqliteIdentityRepository } from './sqlite-identity-repository.js'

const PASSWORD_HASH_KEY = 'password_hash'

/** 首启用 PINBOARD_PASSWORD 直接设密码（已设过则忽略，避免环境变量覆盖用户改过的密码）。 */
export function bootstrapPassword(db: DatabaseSync): void {
  const envPassword = process.env.PINBOARD_PASSWORD
  if (!envPassword) return
  const repo = new SqliteIdentityRepository(db)
  if (repo.getSettingSync(PASSWORD_HASH_KEY)) return
  repo.setSettingSync(PASSWORD_HASH_KEY, hashPassword(envPassword))
  console.log('  已用 PINBOARD_PASSWORD 初始化登录密码')
}
