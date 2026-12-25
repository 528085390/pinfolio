// 兼容门面：通过注入创建标签路由
import { TagsUseCases } from '../contexts/assets/application/assets-use-cases.js'
import { SqliteTagsRepository } from '../contexts/assets/infrastructure/sqlite-assets-repository.js'
import { createTagsRoute } from '../contexts/assets/interfaces/http/tags-route.js'

export const tagsRoute = createTagsRoute(new TagsUseCases(new SqliteTagsRepository()))
