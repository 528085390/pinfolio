import { db } from '../db.js'
import { HostsUseCases } from '../contexts/hosts/application/hosts-use-cases.js'
import { HostMonitorBridgeAdapter } from '../contexts/hosts/infrastructure/host-monitor-bridge.js'
import { JsonServiceRulesRepository } from '../contexts/hosts/infrastructure/json-service-rules-repo.js'
import { createHostsRouteFromUseCases } from '../contexts/hosts/interfaces/http/hosts-route.js'
import { getGlobalEngine } from '../contexts/monitoring/application/monitor-engine.js'
import { MonitorStore } from '../contexts/monitoring/infrastructure/sqlite-monitor-repository.js'
import { defaultHostsConfigRepo } from './config.js'
import { defaultMetricsCollector } from './poll.js'
import { defaultHostSamplesRepo } from './store.js'

const serviceRulesRepo = new JsonServiceRulesRepository()
const monitorBridge = new HostMonitorBridgeAdapter(new MonitorStore(db), getGlobalEngine, serviceRulesRepo)

const useCases = new HostsUseCases({
  config: defaultHostsConfigRepo,
  samples: defaultHostSamplesRepo,
  serviceRules: serviceRulesRepo,
  collector: defaultMetricsCollector,
  monitors: monitorBridge,
})

export const hostsRoute = createHostsRouteFromUseCases(useCases)
