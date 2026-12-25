import type { LinkRule } from './links.js'
import type { QuickLink } from './quick.js'
import type { ActionRecipe } from './recipe.js'
import type { HeartbeatRow, MonitorRow, OutboundConfig, ProbeResult, ResolvedOutbound } from './types.js'

export interface MonitorRepository {
  getAllMonitors(activeOnly?: boolean): MonitorRow[]
  getMonitorById(id: number): MonitorRow | null
  getMonitorByPushToken(token: string): MonitorRow | null
  rotatePushToken(id: number): string | null
  getMonitorsByGroup(groupName: string): MonitorRow[]
  insertMonitor(m: Partial<MonitorRow>): number
  updateMonitor(id: number, patch: Partial<MonitorRow>): boolean
  deleteMonitor(id: number): boolean
  deleteMonitorsByGroup(groupName: string): number
  recordHeartbeat(beat: Omit<HeartbeatRow, 'id'>): number
  getRecentHeartbeats(monitorId: number, limit?: number): HeartbeatRow[]
  getLatestHeartbeat(monitorId: number): HeartbeatRow | null
  getLatestHeartbeats(monitorIds?: number[]): Map<number, HeartbeatRow>
  getRecentHeartbeatsBatch(monitorIds: number[], limit?: number): Map<number, HeartbeatRow[]>
  getUptime24h(cutoffIso: string): Map<number, { total: number; up: number; pct: number }>
  pruneHeartbeats(keepDays?: number): number
}

export interface MonitorProbePort {
  probe(monitor: MonitorRow, outbound: ResolvedOutbound): Promise<ProbeResult>
}

export interface MonitorEnginePort {
  isRunning(): boolean
  start(): void
  stop(): void
  refreshSchedule(): void
  cancelSchedule(monitorId: number): void
  scheduleMonitor(monitorId: number, delayMs?: number): void
  probeNow(monitorId: number): Promise<ProbeResult>
  notifyBeat(monitorId: number, beat: HeartbeatRow): void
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
  backupBeforeDelete(): string | null
  refreshSnapshot(store: MonitorRepository): void
}

export interface OutboundSettingsRepository {
  readSettings(): Record<string, any>
  saveSettings(mode: 'direct' | 'proxy', changedAt: string, proxyWrite?: Record<string, any>): void
  getGlobalOutbound(): OutboundConfig
}

export interface SecretEncryptorPort {
  encryptIfNeeded(plain: string): string
}
