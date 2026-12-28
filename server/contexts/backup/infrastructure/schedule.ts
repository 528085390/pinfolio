import type { DatabaseSync } from 'node:sqlite'
import { scheduledEnabled } from '../domain/core.js'

export { scheduledEnabled }

function backupHour(): number {
  const n = Number(process.env.BACKUP_HOUR ?? 3)
  return Number.isInteger(n) && n >= 0 && n <= 23 ? n : 3
}

function msUntilNext(now: Date): number {
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), backupHour(), 0, 0, 0)
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1)
  return next.getTime() - now.getTime()
}

let timer: ReturnType<typeof setTimeout> | null = null

export function stopBackupScheduler(): void {
  if (timer) clearTimeout(timer)
  timer = null
}

export function startBackupScheduler(db: DatabaseSync): () => void {
  if (!scheduledEnabled()) return () => {}
  if (timer) return stopBackupScheduler
  const schedule = () => {
    const wait = msUntilNext(new Date())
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
