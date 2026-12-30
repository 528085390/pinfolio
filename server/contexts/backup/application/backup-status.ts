import type { BackupHistory, BackupOverview, LocalFile } from '../../../../shared/backup.js'
import { backupHour, localEnabled, scheduledEnabled } from '../domain/core.js'

export function backupOverview(
  backend: BackupOverview['backend'],
  history: BackupHistory,
  list: () => LocalFile[],
  configuredKeep: number,
): BackupOverview {
  // 目录不可读恰好是最需要看失败记录的时候，不能把未知计数当成空目录。
  let files: LocalFile[] = []
  let listError = false
  try { files = list() } catch { listError = true }
  const n = Math.floor(configuredKeep)
  const keep = Number.isSafeInteger(n) && n > 0 ? n : null
  return {
    backend,
    capabilities: { remote: backend === 'sqlite' },
    schedule: {
      enabled: scheduledEnabled(),
      hour: backupHour(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    },
    retention: { keep, onLocalSuccess: keep !== null && localEnabled() },
    local: { ...history, enabled: localEnabled(), count: listError ? null : files.length, listError, files },
  }
}
