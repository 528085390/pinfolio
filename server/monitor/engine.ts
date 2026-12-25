import type { DatabaseSync } from 'node:sqlite'
import {
  MonitorEngine as CoreMonitorEngine,
  getGlobalEngine,
  setGlobalEngine,
} from '../contexts/monitoring/application/monitor-engine.js'
import type { HeartbeatRow, OutboundConfig } from '../contexts/monitoring/domain/types.js'
import { DefaultMonitorProbeAdapter } from '../contexts/monitoring/infrastructure/probes/index.js'
import type { MonitorStore } from '../contexts/monitoring/infrastructure/sqlite-monitor-repository.js'

export interface MonitorEngineOptions {
  db: DatabaseSync
  store: MonitorStore
  getGlobalOutbound?: () => OutboundConfig
  onBeat?: (monitorId: number, beat: HeartbeatRow) => void
  maxConcurrency?: number
}

const defaultProbeAdapter = new DefaultMonitorProbeAdapter()

export class MonitorEngine extends CoreMonitorEngine {
  constructor(options: MonitorEngineOptions) {
    super({
      store: options.store,
      probe: defaultProbeAdapter,
      getGlobalOutbound: options.getGlobalOutbound,
      onBeat: options.onBeat,
      maxConcurrency: options.maxConcurrency,
    })
  }
}

export { getGlobalEngine, setGlobalEngine }
