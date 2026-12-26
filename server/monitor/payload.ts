import type { LinkRule } from '../contexts/monitoring/domain/links.js'
import type { QuickLink } from '../contexts/monitoring/domain/quick.js'
import type { MonitorStore } from '../contexts/monitoring/infrastructure/sqlite-monitor-repository.js'
import {
  BEAT_MSG_MAX,
  BEAT_WINDOW,
  assembleMonitorsPayload,
  clipMsg,
  mapBeat,
  toIso,
  toneChar,
  type Group,
  type Monitor,
  type MonitorsPayload,
} from '../contexts/monitoring/application/payload.js'
import { FileMonitorMetadataAdapter } from '../contexts/monitoring/infrastructure/config-files.js'

const defaultMetadata = new FileMonitorMetadataAdapter()

export function buildMonitorsPayload(
  store: MonitorStore,
  options: {
    base?: string
    slug?: string
    title?: string
    now?: string
    quick?: QuickLink[]
    links?: LinkRule[]
  } = {},
): MonitorsPayload {
  const allMonitors = store.getAllMonitors()
  const cutoff = new Date(Date.now() - 24 * 3600 * 1000).toISOString()
  const uptimeMap = store.getUptime24h(cutoff)
  const recentBatch = store.getRecentHeartbeatsBatch(
    allMonitors.map((m) => m.id),
    BEAT_WINDOW,
  )
  return assembleMonitorsPayload(allMonitors, uptimeMap, recentBatch, {
    metadata: defaultMetadata,
    ...options,
  })
}

export { BEAT_MSG_MAX, BEAT_WINDOW, clipMsg, mapBeat, toIso, toneChar }
export type { Group, Monitor, MonitorsPayload }
