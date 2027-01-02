// 设置页「数据」卡片的纯文案映射：严格由后端上报的存储能力驱动。
import { describeStorageCapabilities, type ReportedDatabaseEngine, type StorageCapabilities } from '../../../shared/system'
import { t } from '../../lib/i18n'

export type DataExportCopy = {
  engine: ReportedDatabaseEngine
  summary: string
  backupHint: string
}

/**
 * 由存储能力生成中英文一致的「数据」说明与备份提示。
 * 只信任白名单引擎标识（sqlite / postgresql）与固定相对路径 'data/pinboard.db'；
 * 未知引擎一律给中性说明，不编造类型，不渲染任何连接信息或绝对路径。
 */
export function getDataExportCopy(storage?: Partial<StorageCapabilities> | null): DataExportCopy {
  const caps = describeStorageCapabilities(storage?.engine)
  if (caps.engine === 'sqlite') {
    const file = storage?.localFile === 'data/pinboard.db' ? storage.localFile : caps.localFile!
    return {
      engine: 'sqlite',
      summary: t('数据保存在本机 {file}（SQLite），不联网、无第三方账号。', { file }),
      backupHint: t('JSON 导出仅包含便签、资产、标签与自定义字段等逻辑数据子集，便于迁移或留档；完整备份与恢复请前往「备份」页创建 SQLite 快照归档。'),
    }
  }
  if (caps.engine === 'postgresql') {
    return {
      engine: 'postgresql',
      summary: t('数据由当前部署的 PostgreSQL 数据库服务存储，不展示主机、端口、库名、账号或连接串等内部信息。'),
      backupHint: t('JSON 导出仅包含便签、资产、标签与自定义字段等逻辑数据子集，与数据库级完整备份的范围、用途和恢复路径不同；完整备份与恢复请以「备份」页（PostgreSQL 逻辑快照）或数据库服务自身备份为准。'),
    }
  }
  return {
    engine: 'unknown',
    summary: t('当前无法确认后端数据库类型，暂不假定存储引擎或文件路径（可在「系统运行状态」中查看）。'),
    backupHint: t('JSON 导出仅包含便签、资产、标签与自定义字段等逻辑数据子集；完整备份与恢复方式请以「备份」页及实际部署环境为准。'),
  }
}
