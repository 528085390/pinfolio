import { DATA_DIR } from '../shared/infrastructure/paths.js'
import { SqliteOutboundSettingsRepository } from '../contexts/monitoring/infrastructure/sqlite-outbound-repository.js'
import type { Hono } from 'hono'
import type { DatabaseSync } from 'node:sqlite'
import { MonitorsUseCases } from '../contexts/monitoring/application/monitoring-use-cases.js'
import type { MonitorEnginePort, MonitorRepository } from '../contexts/monitoring/domain/repositories.js'
import { FileMonitorMetadataAdapter } from '../contexts/monitoring/infrastructure/config-files.js'
import { SqliteMonitorBackupAdapter } from '../contexts/monitoring/infrastructure/monitor-backup.js'
import {
  createMonitorsRouteFromUseCases,
  isJsonContentType,
  kumaErrorStatus,
} from '../contexts/monitoring/interfaces/http/monitors-route.js'
import { createPushRouteFromUseCases } from '../contexts/monitoring/interfaces/http/push-route.js'

export interface MonitorsRouteOptions {
  db: DatabaseSync
  store: MonitorRepository
  engine: MonitorEnginePort
}

export interface PushRouteOptions {
  store: MonitorRepository
  engine: MonitorEnginePort
  now?: () => number
  minIntervalMs?: number
}

const defaultMetadata = new FileMonitorMetadataAdapter()

export function createMonitorsRoute(options: MonitorsRouteOptions): Hono {
  const useCases = new MonitorsUseCases({
    store: options.store,
    engine: options.engine,
    metadata: defaultMetadata,
    outbound: new SqliteOutboundSettingsRepository(options.db, DATA_DIR),
    backup: new SqliteMonitorBackupAdapter(options.db),
  })
  return createMonitorsRouteFromUseCases(useCases)
}

export function createPushRoute(options: PushRouteOptions): Hono {
  const useCases = new MonitorsUseCases({
    store: options.store,
    engine: options.engine,
    metadata: defaultMetadata,
    backup: { backupBeforeDelete: () => null, refreshSnapshot: () => {} },
  })
  return createPushRouteFromUseCases(useCases, {
    now: options.now,
    minIntervalMs: options.minIntervalMs,
  })
}

export { isJsonContentType, kumaErrorStatus }
