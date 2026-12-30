import type { DatabaseSync } from 'node:sqlite'
import { msUntilBackup, scheduledEnabled } from '../domain/core.js'

export { scheduledEnabled }

let timer: ReturnType<typeof setTimeout> | null = null

export function stopBackupScheduler(): void {
  if (timer) clearTimeout(timer)
  timer = null
}

export function startBackupScheduler(db: DatabaseSync): () => void {
  if (!scheduledEnabled()) return () => {}
  if (timer) return stopBackupScheduler
  const schedule = () => {
    const wait = msUntilBackup(new Date())
    timer = setTimeout(async () => {
      try {
        const { runBackup } = await import('../../../backup/run.js')
        const r = await runBackup(db, { trigger: 'scheduled' })
        console.log('[backup] 定时备份完成', JSON.stringify(r))
      } catch (e) {
        console.error('[backup] 定时备份失败:', String(e))
      }
      schedule()
    }, wait)
    timer.unref?.()
  }
  schedule()
  return stopBackupScheduler
}
