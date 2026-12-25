// 兼容门面：通过注入创建认证路由
import { db } from '../db.js'
import { demoInfo } from '../demo.js'
import { IdentityUseCases } from '../contexts/identity/application/identity-use-cases.js'
import { SqliteIdentityRepository } from '../contexts/identity/infrastructure/sqlite-identity-repository.js'
import { createAuthRoute } from '../contexts/identity/interfaces/http/auth-route.js'

const useCases = new IdentityUseCases({ repo: new SqliteIdentityRepository(db), getDemoInfo: demoInfo })
export const authRoute = createAuthRoute(useCases)
