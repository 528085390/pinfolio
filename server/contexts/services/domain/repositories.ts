import type { ServicesData, ServicesLedger, ServicesPayload } from './model.js'

/** 服务台账仓储端口（Domain 层只定义契约，不感知 JSON 文件与备份路径） */
export interface ServicesLedgerRepository {
  load(): ServicesPayload
  save(data: ServicesData): ServicesPayload
  readLedger(file?: string): ServicesLedger
  listBackups(): string[]
}
