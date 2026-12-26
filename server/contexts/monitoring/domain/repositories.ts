import type { LinkRule } from './links.js'
import type { QuickLink } from './quick.js'
import type { ActionRecipe } from './recipe.js'
import type { HeartbeatRow, MonitorRow, OutboundConfig, ProbeResult, ResolvedOutbound } from './types.js'

export type MaybePromise<T> = T | Promise<T>

export interface MonitorRepository {
  getAllMonitors(activeOnly?: boolean): MaybePromise<MonitorRow[]>
  getMonitorById(id: number): MaybePromise<MonitorRow | null>
  getMonitorByPushToken(token: string): MaybePromise<MonitorRow | null>
  rotatePushToken(id: number): MaybePromise<string | null>
  getMonitorsByGroup(groupName: string): MaybePromise<MonitorRow[]>
  /** 在写事务内查重，返回 null 表示已存在同名观测项。 */
  createStandalone(row: MonitorRow, graceS: number | null): MaybePromise<MonitorRow | null>
  configureWatch(id: number, graceS: number | null): MaybePromise<void>
  setActive(id: number, active: boolean): MaybePromise<void>
  receivePush(beat: Omit<HeartbeatRow, 'id'>, token: string): MaybePromise<number | null>
  scanMissing(): MaybePromise<number>
  insertMonitor(m: Partial<MonitorRow>): MaybePromise<number>
  updateMonitor(id: number, patch: Partial<MonitorRow>): MaybePromise<boolean>
  deleteMonitor(id: number): MaybePromise<boolean>
  deleteMonitorsByGroup(groupName: string): MaybePromise<number>
  recordHeartbeat(beat: Omit<HeartbeatRow, 'id'>): MaybePromise<number>
  getRecentHeartbeats(monitorId: number, limit?: number): MaybePromise<HeartbeatRow[]>
  getLatestHeartbeat(monitorId: number): MaybePromise<HeartbeatRow | null>
  getLatestHeartbeats(monitorIds?: number[]): MaybePromise<Map<number, HeartbeatRow>>
  getRecentHeartbeatsBatch(monitorIds: number[], limit?: number): MaybePromise<Map<number, HeartbeatRow[]>>
  getUptime24h(cutoffIso: string): MaybePromise<Map<number, { total: number; up: number; pct: number }>>
  pruneHeartbeats(keepDays?: number): MaybePromise<number>
}

export interface MonitorProbePort {
  probe(monitor: MonitorRow, outbound: ResolvedOutbound, previewSignal?: AbortSignal): Promise<ProbeResult>
}

export interface MonitorEnginePort {
  isRunning(): boolean
  start(): void | Promise<void>
  stop(): void
  refreshSchedule(): void | Promise<void>
  cancelSchedule(monitorId: number): void
  scheduleMonitor(monitorId: number, delayMs?: number): void | Promise<void>
  preview?(monitor: MonitorRow): Promise<ProbeResult>
  probeNow(monitorId: number): Promise<ProbeResult>
  notifyBeat(monitorId: number, beat: HeartbeatRow): MaybePromise<void>
}

export interface StepResult {
  type: string
  label: string
  ok: boolean
  detail: string
  ms: number
}

export interface MonitorMetadataPort {
  loadLinks(): LinkRule[]
  loadQuick(): QuickLink[]
  resolveAction(m: { id: number; name: string; type: string }): ActionRecipe
  runRecipe(
    id: number,
    recipe: ActionRecipe,
    engine?: Pick<MonitorEnginePort, 'probeNow'>,
  ): Promise<{ ok: boolean; steps: StepResult[] }>
}

export interface MonitorBackupPort {
  backupBeforeDelete(): MaybePromise<string | null>
  refreshSnapshot(store: MonitorRepository): void
}

export interface OutboundSettingsRepository {
  readSettings(): MaybePromise<Record<string, any>>
  saveSettings(mode: 'direct' | 'proxy', changedAt: string, proxyWrite?: Record<string, any>): MaybePromise<void>
  getGlobalOutbound(): MaybePromise<OutboundConfig>
}

export interface SecretEncryptorPort {
  encryptIfNeeded(plain: string): string
}
