import type { PollResult } from '../contexts/hosts/domain/repositories.js'
import {
  HostMetricsCollectorAdapter,
  isSshSource,
  sshTargetOf,
} from '../contexts/hosts/infrastructure/host-metrics-collector.js'
import { defaultHostsConfigRepo } from './config.js'
import { defaultHostSamplesRepo } from './store.js'

export type { PollResult }
export { isSshSource, sshTargetOf }

export const defaultMetricsCollector = new HostMetricsCollectorAdapter(
  defaultHostsConfigRepo,
  defaultHostSamplesRepo,
)

export const lastPoll = () => defaultMetricsCollector.lastPoll()
export const pollAll = (force = false, collectFirst = false) => defaultMetricsCollector.pollAll(force, collectFirst)
export const stopMetricsPoller = () => defaultMetricsCollector.stopPoller()
export const startMetricsPoller = () => defaultMetricsCollector.startPoller()
