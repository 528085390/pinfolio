import type { DatabaseSync } from 'node:sqlite'

/** 与主机卡共用资产关联口径，不向其他上下文暴露任意自定义字段。 */
export function readAssetLinks(db: DatabaseSync) {
  return db.prepare('SELECT id, name, custom FROM assets').all().map(row => {
    const asset = { id: Number(row.id), name: String(row.name) }
    try {
      const custom = JSON.parse(String(row.custom))
      return {
        ...asset,
        hostId: typeof custom?.hostId === 'string' ? custom.hostId : undefined,
        monitorIds: Array.isArray(custom?.monitorIds)
          ? (custom.monitorIds as unknown[]).map(Number).filter(Number.isSafeInteger) : [],
      }
    } catch {
      return asset
    }
  })
}
