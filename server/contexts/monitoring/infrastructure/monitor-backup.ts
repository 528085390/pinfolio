import { redactLogText } from '../../../secrets/crypto.js'
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { DATA_DIR, ROOT } from '../../../db.js'
import type { MonitorBackupPort, MonitorRepository } from '../domain/repositories.js'
import { writeMonitorSnapshot } from './snapshot.js'

function tsStamp(d = new Date()): string {
  const pad = (n: number) => (n < 10 ? '0' + n : String(n))
  return (
    String(d.getFullYear()) +
    pad(d.getMonth() + 1) +
    pad(d.getDate()) +
    '-' +
    pad(d.getHours()) +
    pad(d.getMinutes()) +
    pad(d.getSeconds())
  )
}

export function backupPinboardDb(db: DatabaseSync, dataDir = DATA_DIR): string | null {
  try {
    const backupDir = join(dataDir, 'backups')
    mkdirSync(backupDir, { recursive: true })
    const target = join(backupDir, 'pinboard-monitor-del-' + tsStamp() + '.db')
    try {
      db.exec("VACUUM INTO '" + target.replace(/'/g, "''") + "'")
    } catch {
      const dbFile = join(dataDir, 'pinboard.db')
      if (existsSync(dbFile)) {
        copyFileSync(dbFile, target)
        if (existsSync(dbFile + '-wal')) copyFileSync(dbFile + '-wal', target + '-wal')
      }
    }
    const files = readdirSync(backupDir)
      .filter((f) => /^pinboard-monitor-del-\d{8}-\d{6}\.db$/.test(f))
      .map((f) => ({ f, t: statSync(join(backupDir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t)
    for (const old of files.slice(5)) {
      try {
        unlinkSync(join(backupDir, old.f))
      } catch {
        /* ignore */
      }
    }
    return target
  } catch {
    return null
  }
}

let snapshotTimer: NodeJS.Timeout | null = null

export function refreshMonitorSnapshot(store: MonitorRepository, delay = 1500): void {
  if (snapshotTimer) clearTimeout(snapshotTimer)
  snapshotTimer = setTimeout(() => {
    snapshotTimer = null
    const target = process.env.MONITOR_SNAPSHOT || resolve(ROOT, 'SNAPSHOT-MONITORS.md')
    try {
      const res = writeMonitorSnapshot(target, store)
      if (res instanceof Promise) {
        void res.catch((e) => console.warn('[monitor-snapshot] 写入失败：', redactLogText(e)))
      }
    } catch (e) {
      console.warn('[monitor-snapshot] 写入失败：', redactLogText(e))
    }
  }, delay)
  if ((snapshotTimer as any)?.unref) (snapshotTimer as any).unref()
}

export class SqliteMonitorBackupAdapter implements MonitorBackupPort {
  constructor(private readonly db: DatabaseSync, private readonly dataDir = DATA_DIR) {}

  backupBeforeDelete(): string | null {
    return backupPinboardDb(this.db, this.dataDir)
  }

  refreshSnapshot(store: MonitorRepository): void {
    refreshMonitorSnapshot(store)
  }
}
