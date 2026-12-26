import type { BackgroundJobDefinition } from '../../../shared/domain/scheduler.js'
import type { MonitorRepository } from '../domain/repositories.js'

export function pushWatchJob(store: MonitorRepository): BackgroundJobDefinition {
  return {
    name: 'push-watch-scan',
    intervalMs: 30_000,
    async run(signal) {
      if (!signal.aborted) await store.scanMissing()
    },
  }
}
