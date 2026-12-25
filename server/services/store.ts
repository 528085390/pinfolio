// 兼容门面：实现已收敛到 server/contexts/services/infrastructure/json-services-repository.ts
export {
  JsonServicesRepository,
  SERVICES_FILE,
  listBackups,
  loadServices,
  readServicesLedger,
  saveServices,
  type ServicesLedger,
  type ServicesPayload,
} from '../contexts/services/infrastructure/json-services-repository.js'
