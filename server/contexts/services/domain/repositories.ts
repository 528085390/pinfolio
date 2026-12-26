import type {
  ServicesData,
  ServicesImportResult,
  ServicesLedger,
  ServicesPayload,
  ServicesSaveOptions,
} from './model.js'

/** 服务台账仓储端口（Domain 层只定义契约，不感知 JSON 文件 / PostgreSQL 与备份路径） */
export interface ServicesLedgerRepository {
  load(): Promise<ServicesPayload>
  save(data: ServicesData, opts?: ServicesSaveOptions): Promise<ServicesPayload>
  readLedger(file?: string): Promise<ServicesLedger>
  listBackups(): Promise<string[]>
  exportLedgerJson?(): Promise<string>
  importLedgerJson?(rawJson: string, opts?: ServicesSaveOptions): Promise<ServicesImportResult>
}
