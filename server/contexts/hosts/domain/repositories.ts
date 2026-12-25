import type { HostMeta, MetricsConfig } from './hostmeta.js'
import type { HostProbeBeatRow, HostProbeMonitorRow } from './hostprobe.js'
import type { ServiceRule } from './services.js'

export type StoredSample = { host: string; ts: number; data: any; received_at: string }
export type PollResult = { at: number; ok: number; failed: { id: string; error: string }[] }

export type HostTemplates = {
  port?: number
  http?: { url: string; keyword: string }
  services: { unit: string; ssh: { user: string; key: string } }[]
}

export interface HostsConfigRepository {
  getConfig(): MetricsConfig
  saveHosts(hosts: HostMeta[]): HostMeta[]
}

export interface HostSamplesRepository {
  latestSamples(): Map<string, StoredSample>
  seriesSince(host: string, sinceTs: number): [number, number, number][]
  sampleCount(): number
  deleteSamples(host: string): number
}

export interface HostServiceRulesRepository {
  load(): ServiceRule[]
  save(rules: ServiceRule[]): ServiceRule[]
}

export interface HostMetricsCollectorPort {
  pollAll(force?: boolean, collectFirst?: boolean): Promise<PollResult>
  lastPoll(): PollResult
}

export interface HostMonitorBridgePort {
  getAllMonitors(): HostProbeMonitorRow[]
  getRecentHeartbeats(monitorId: number, limit: number): HostProbeBeatRow[]
  readTemplates(body: any): HostTemplates
  provisionMonitors(
    host: HostMeta,
    address: string,
    templates: HostTemplates,
  ): { ok: true; groupName: string; monitors: { id: number; name: string; unit?: string }[] } | { ok: false; error: string }
  deleteMonitor(id: number): void
  refreshSchedule(): void
}
