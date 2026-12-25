// 兼容门面：通过注入创建服务台账路由
import { ServicesUseCases } from '../contexts/services/application/services-use-cases.js'
import { JsonServicesRepository } from '../contexts/services/infrastructure/json-services-repository.js'
import { createServicesRoute } from '../contexts/services/interfaces/http/services-route.js'

export const servicesRoute = createServicesRoute(new ServicesUseCases(new JsonServicesRepository()))
