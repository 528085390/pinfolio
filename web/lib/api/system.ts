import type { ReportedDatabaseEngine, StorageCapabilities } from '../../../shared/system'
import { request } from './http'

export type { BackupMethod, DatabaseEngine, ReportedDatabaseEngine, StorageCapabilities } from '../../../shared/system'

export type SystemPoolStats = {
  totalCount: number
  idleCount: number
  waitingCount: number
}

export type SystemBackupSummary = {
  file: string | null
  at: string | null
  size: number | null
  ageHours: number | null
}

export type SystemAlert = {
  code: string
  level: 'warn' | 'error'
  message: string
  target?: string
}

export type SystemStatus = {
  version: string
  commit: string
  schemaVersion: string | number | null
  database: ReportedDatabaseEngine
  storage?: StorageCapabilities
  buildTime: string | null
  nodeVersion: string
  uptimeSec: number
  instanceId: string
  pool: SystemPoolStats | null
  lastBackup: SystemBackupSummary | null
  alerts: SystemAlert[]
  jobSummary: {
    total: number
    running: number
    failed: number
  }
}

export type SystemJob = {
  name: string
  status: 'idle' | 'running' | 'succeeded' | 'failed'
  running: boolean
  intervalMs: number | null
  lastStartedAt: string | null
  lastFinishedAt: string | null
  lastSuccessAt: string | null
  lastDurationMs: number | null
  consecutiveFailures: number
  runCount: number
  skippedCount: number
  lastError: string | null
}

export type SystemJobsPayload = {
  jobs: SystemJob[]
}

export const systemApi = {
  status: (signal?: AbortSignal) => request<SystemStatus>('/system/status', { signal }),
  jobs: (signal?: AbortSignal) => request<SystemJobsPayload>('/system/jobs', { signal }),
}
