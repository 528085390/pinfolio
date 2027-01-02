// 非敏感的数据库引擎与存储能力描述（前后端共用，零外部依赖、零环境变量读取）。

export type DatabaseEngine = 'postgresql' | 'sqlite'
export type ReportedDatabaseEngine = DatabaseEngine | 'unknown'
export type BackupMethod = 'json-export' | 'sqlite-backup' | 'pg-logical-backup' | 'database-backup'

export interface StorageCapabilities {
  /** 实际后端引擎标识；无法识别时为 'unknown'，绝不编造类型 */
  readonly engine: ReportedDatabaseEngine
  /** 仅 SQLite 返回固定相对路径 'data/pinboard.db'；PostgreSQL / unknown 恒为 null */
  readonly localFile: 'data/pinboard.db' | null
  /** JSON 导出覆盖范围（固定为逻辑数据子集：便签/资产/标签/自定义字段） */
  readonly jsonExportScope: 'logical-subset'
  /** 可用备份/导出方式标识 */
  readonly backupMethods: readonly BackupMethod[]
}

/** 将任意输入归一为白名单引擎标识；绝不回显原始值（防止意外泄露连接信息）。 */
export function normalizeDatabaseEngine(raw: unknown): ReportedDatabaseEngine {
  if (typeof raw !== 'string') return 'unknown'
  const v = raw.trim().toLowerCase()
  if (v === 'sqlite' || v === 'postgresql') return v
  return 'unknown'
}

/** 由白名单引擎标识生成非敏感存储能力描述（不读环境变量、不拼绝对路径）。 */
export function describeStorageCapabilities(engine: unknown): StorageCapabilities {
  const normalized = normalizeDatabaseEngine(engine)
  if (normalized === 'sqlite') {
    return {
      engine: 'sqlite',
      localFile: 'data/pinboard.db',
      jsonExportScope: 'logical-subset',
      backupMethods: ['json-export', 'sqlite-backup'],
    }
  }
  if (normalized === 'postgresql') {
    return {
      engine: 'postgresql',
      localFile: null,
      jsonExportScope: 'logical-subset',
      backupMethods: ['json-export', 'pg-logical-backup', 'database-backup'],
    }
  }
  return {
    engine: 'unknown',
    localFile: null,
    jsonExportScope: 'logical-subset',
    backupMethods: ['json-export'],
  }
}

/**
 * 统一解析系统状态上报的引擎与存储能力（DataCard 与 SystemStatusCard 共用）。
 * 若 database 与 storage.engine 同时存在且归一化后不一致，一律降级为 unknown，
 * 避免两张卡片各读一个字段而自相矛盾。
 */
export function resolveReportedStorage(
  status?: { database?: unknown; storage?: Partial<StorageCapabilities> | null } | null,
): StorageCapabilities {
  if (!status) return describeStorageCapabilities('unknown')
  const dbEngine = normalizeDatabaseEngine(status.database)
  const hasStorageEngine =
    status.storage != null &&
    typeof status.storage === 'object' &&
    status.storage.engine !== undefined &&
    status.storage.engine !== null
  if (hasStorageEngine) {
    const storageEngine = normalizeDatabaseEngine(status.storage!.engine)
    if (dbEngine === 'unknown' || storageEngine === 'unknown' || dbEngine !== storageEngine) {
      return describeStorageCapabilities('unknown')
    }
    return describeStorageCapabilities(dbEngine)
  }
  return describeStorageCapabilities(dbEngine)
}
