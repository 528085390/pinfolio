import type { DatabaseSync } from 'node:sqlite'
import { IdentityUseCases } from '../application/identity-use-cases.js'
import { SqliteIdentityRepository } from './sqlite-identity-repository.js'

/** 首启用 PINBOARD_PASSWORD 直接设密码（已设过则忽略，避免环境变量覆盖用户改过的密码）。 */
export function bootstrapPassword(db: DatabaseSync): void {
  const useCases = new IdentityUseCases({ repo: new SqliteIdentityRepository(db) })
  if (useCases.bootstrapPassword(process.env.PINBOARD_PASSWORD)) {
    console.log('  已用 PINBOARD_PASSWORD 初始化登录密码')
  }
}
