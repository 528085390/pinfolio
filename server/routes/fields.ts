// 兼容门面：通过注入创建字段路由
import { FieldsUseCases } from '../contexts/assets/application/assets-use-cases.js'
import { SqliteFieldsRepository } from '../contexts/assets/infrastructure/sqlite-assets-repository.js'
import { createFieldsRoute } from '../contexts/assets/interfaces/http/fields-route.js'

export const fieldsRoute = createFieldsRoute(new FieldsUseCases(new SqliteFieldsRepository()))
