import type { HostMeta, MetricsConfig } from './hostmeta.js'
import type { HostProbeBeatRow, HostProbeMonitorRow } from './hostprobe.js'
import type { ServiceRule } from './services.js'

export type MaybePromise<T> = T | Promise<T>

export type StoredSample = { host: string; ts: number; data: any; received_at: string }
export type PollResult = { at: number; ok: number; failed: { id: string; error: string }[] }

export type HostTemplates = {
  port?: number
  http?: { url: string; keyword: string }
  services: { unit: string; ssh: { user: string; key: string } }[]
}

export interface HostsConfigRepository {
  getConfig(): MaybePromise<MetricsConfig>
  saveHosts(hosts: HostMeta[]): MaybePromise<HostMeta[]>
  saveHostWithMonitors?(
    host: HostMeta,
    createMonitors: (host: HostMeta) => Promise<number[]>,
  ): Promise<{ host: HostMeta; monitorIds: number[] }>
  saveBase?(base: string): MaybePromise<void>
  exportMetricsConfigJson?(): MaybePromise<string>
  importMetricsConfigJson?(raw: string): MaybePromise<MetricsConfig>
}

export interface HostSamplesRepository {
  saveSample?(host: string, ts: number, data: any): MaybePromise<void>
  latestSamples(): MaybePromise<Map<string, StoredSample>>
  seriesSince(host: string, sinceTs: number): MaybePromise<[number, number, number][]>
  pruneOld?(days?: number): MaybePromise<number>
  sampleCount(): MaybePromise<number>
  deleteSamples(host: string): MaybePromise<number>
}

export interface HostServiceRulesRepository {
  load(): MaybePromise<ServiceRule[]>
  save(rules: ServiceRule[]): MaybePromise<ServiceRule[]>
}

export interface HostMetricsCollectorPort {
  pollAll(force?: boolean, collectFirst?: boolean): Promise<PollResult>
  lastPoll(): PollResult
}

export interface HostMonitorBridgePort {
  getAllMonitors(): MaybePromise<HostProbeMonitorRow[]>
  getRecentHeartbeats(monitorId: number, limit: number): MaybePromise<HostProbeBeatRow[]>
  readTemplates(body: any): HostTemplates
  provisionMonitors(
    host: HostMeta,
    address: string,
    templates: HostTemplates,
  ): MaybePromise<
    | { ok: true; groupName: string; monitors: { id: number; name: string; unit?: string }[] }
    | { ok: false; error: string }
  >
  deleteMonitor(id: number): MaybePromise<void>
  refreshSchedule(): void | Promise<void>
}
