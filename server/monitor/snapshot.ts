import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { MonitorStore } from '../contexts/monitoring/infrastructure/sqlite-monitor-repository.js'
import {
  TYPE_LABEL,
  cell,
  fmtLocal,
  formatPolicyLabel,
  formatTarget,
  renderMonitorSnapshot,
  writeMonitorSnapshot,
} from '../contexts/monitoring/infrastructure/snapshot.js'

export {
  TYPE_LABEL,
  cell,
  fmtLocal,
  formatPolicyLabel,
  formatTarget,
  renderMonitorSnapshot,
  writeMonitorSnapshot,
}

const entry = process.argv[1] ? pathToFileURL(process.argv[1]).href : ''
if (entry && import.meta.url === entry) {
  const { db, ROOT } = await import('../db.js')
  const store = new MonitorStore(db)
  const target = process.env.MONITOR_SNAPSHOT || path.resolve(ROOT, 'SNAPSHOT-MONITORS.md')
  try {
    writeMonitorSnapshot(target, store)
    console.log('已生成 ' + target)
  } catch (e) {
    console.warn('[monitor-snapshot] 写入失败：', e)
  }
}
