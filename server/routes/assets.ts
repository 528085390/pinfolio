// 兼容门面：通过注入创建资产路由
import { AssetsUseCases } from '../contexts/assets/application/assets-use-cases.js'
import { SqliteAssetsRepository } from '../contexts/assets/infrastructure/sqlite-assets-repository.js'
import { createAssetsRoute } from '../contexts/assets/interfaces/http/assets-route.js'

export const assetsRoute = createAssetsRoute(new AssetsUseCases(new SqliteAssetsRepository()))
