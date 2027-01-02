import { Hono } from 'hono'
import type { BackgroundJobRecord, BackgroundJobSnapshot, BackgroundJobStatus } from '../domain/scheduler.js'
import {
  describeStorageCapabilities,
  normalizeDatabaseEngine,
  type ReportedDatabaseEngine,
} from '../../../shared/system.js'
import { getBuildInfo } from '../infrastructure/build-info.js'
import { sanitizeString } from '../infrastructure/logger.js'
import { CONSECUTIVE_FAILURE_ALERT_THRESHOLD } from '../infrastructure/scheduler.js'

export interface SystemPoolStats {
  readonly totalCount: number
  readonly idleCount: number
  readonly waitingCount: number
}

export interface SystemBackupSummary {
  readonly file: string | null
  readonly at: string | null
  readonly size: number | null
  readonly ageHours: number | null
}

export interface SystemAlert {
  readonly code: string
  readonly level: 'warn' | 'error'
  readonly message: string
  readonly target?: string
}

export interface MergedJobView {
  readonly name: string
  readonly status: BackgroundJobStatus
  readonly running: boolean
  readonly intervalMs: number | null
  readonly lastStartedAt: string | null
  readonly lastFinishedAt: string | null
  readonly lastSuccessAt: string | null
  readonly lastDurationMs: number | null
  readonly consecutiveFailures: number
  readonly runCount: number
  readonly skippedCount: number
  readonly lastError: string | null
}

export interface SystemRouteDeps {
  readonly database: ReportedDatabaseEngine
  readonly getInstanceId: () => Promise<string> | string
  readonly getSchemaVersion: () => Promise<string | number | null> | string | number | null
  readonly getPoolStats?: () => SystemPoolStats | null
  readonly getLastBackup?: () => Promise<SystemBackupSummary | null> | SystemBackupSummary | null
  readonly getJobSnapshots?: () => BackgroundJobSnapshot[]
  readonly listPersistedJobs?: () => Promise<BackgroundJobRecord[]> | BackgroundJobRecord[]
  readonly backupEnabled?: () => boolean
  readonly backupMaxAgeHours?: number
}

const DEFAULT_BACKUP_MAX_AGE_HOURS = 26

function toFiniteNumber(value: unknown, fallback = 0): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function toOptionalString(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value
  return null
}

function toOptionalNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

export function mergeJobViews(
  snapshots: readonly BackgroundJobSnapshot[],
  persisted: readonly BackgroundJobRecord[],
): MergedJobView[] {
  const map = new Map<string, MergedJobView>()

  for (const rec of persisted) {
    const meta = rec.meta ?? {}
    const lastError = rec.lastError ? sanitizeString(rec.lastError) : null
    map.set(rec.jobName, {
      name: rec.jobName,
      status: rec.status,
      running: rec.status === 'running',
      intervalMs: toOptionalNumber(meta.intervalMs),
      lastStartedAt: rec.lastStartedAt ?? null,
      lastFinishedAt: rec.lastFinishedAt ?? null,
      lastSuccessAt: toOptionalString(meta.lastSuccessAt) ?? (rec.status === 'succeeded' ? rec.lastFinishedAt ?? null : null),
      lastDurationMs: toOptionalNumber(meta.lastDurationMs),
      consecutiveFailures: toFiniteNumber(meta.consecutiveFailures, 0),
      runCount: toFiniteNumber(meta.runCount, 0),
      skippedCount: toFiniteNumber(meta.skippedCount, 0),
      lastError,
    })
  }

  for (const snap of snapshots) {
    const prev = map.get(snap.name)
    const lastError = snap.lastError ? sanitizeString(snap.lastError) : (snap.status === 'succeeded' ? null : prev?.lastError ?? null)
    const lastSuccessAt =
      snap.lastSuccessAt ??
      (snap.status === 'succeeded' ? snap.lastFinishedAt : null) ??
      prev?.lastSuccessAt ??
      null
    map.set(snap.name, {
      name: snap.name,
      status: snap.status,
      running: snap.running,
      intervalMs: snap.intervalMs ?? prev?.intervalMs ?? null,
      lastStartedAt: snap.lastStartedAt ?? prev?.lastStartedAt ?? null,
      lastFinishedAt: snap.lastFinishedAt ?? prev?.lastFinishedAt ?? null,
      lastSuccessAt,
      lastDurationMs: snap.lastDurationMs ?? prev?.lastDurationMs ?? null,
      consecutiveFailures: Math.max(snap.consecutiveFailures, snap.status === 'succeeded' ? 0 : prev?.consecutiveFailures ?? 0),
      runCount: Math.max(snap.runCount, prev?.runCount ?? 0),
      skippedCount: Math.max(snap.skippedCount, prev?.skippedCount ?? 0),
      lastError,
    })
  }

  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name))
}

function buildAlerts(
  jobs: readonly MergedJobView[],
  lastBackup: SystemBackupSummary | null,
  backupEnabled: boolean,
  backupMaxAgeHours: number,
): SystemAlert[] {
  const alerts: SystemAlert[] = []
  for (const job of jobs) {
    if (job.consecutiveFailures >= CONSECUTIVE_FAILURE_ALERT_THRESHOLD) {
      alerts.push({
        code: 'job.consecutive_failures',
        level: 'error',
        target: job.name,
        message: `Job "${job.name}" failed ${job.consecutiveFailures} times consecutively`,
      })
    }
  }
  if (backupEnabled && lastBackup && lastBackup.ageHours !== null && lastBackup.ageHours > backupMaxAgeHours) {
    alerts.push({
      code: 'backup.stale',
      level: 'warn',
      message: `Last backup is ${Math.floor(lastBackup.ageHours)}h old (threshold: ${backupMaxAgeHours}h)`,
    })
  }
  return alerts
}

export function createSystemRoute(deps: SystemRouteDeps): Hono {
  const route = new Hono()
  const maxAgeHours = deps.backupMaxAgeHours ?? DEFAULT_BACKUP_MAX_AGE_HOURS

  async function loadMergedJobs(): Promise<MergedJobView[]> {
    const snapshots = deps.getJobSnapshots ? deps.getJobSnapshots() : []
    let persisted: BackgroundJobRecord[] = []
    if (deps.listPersistedJobs) {
      try {
        persisted = await deps.listPersistedJobs()
      } catch {
        persisted = []
      }
    }
    return mergeJobViews(snapshots, persisted)
  }

  route.get('/status', async (c) => {
    const [instanceId, schemaVersion, lastBackup, jobs] = await Promise.all([
      Promise.resolve(deps.getInstanceId()).catch(() => 'unknown'),
      Promise.resolve(deps.getSchemaVersion()).catch(() => null),
      deps.getLastBackup ? Promise.resolve(deps.getLastBackup()).catch(() => null) : Promise.resolve(null),
      loadMergedJobs(),
    ])
    const engine = normalizeDatabaseEngine(deps.database)
    const build = getBuildInfo({
      database: engine,
      schemaVersion,
    })
    const storage = describeStorageCapabilities(engine)
    const pool = deps.getPoolStats ? deps.getPoolStats() : null
    const backupEnabled = deps.backupEnabled ? deps.backupEnabled() : process.env.BACKUP !== '0'
    const alerts = buildAlerts(jobs, lastBackup, backupEnabled, maxAgeHours)

    return c.json({
      ...build,
      storage,
      instanceId,
      pool,
      lastBackup,
      alerts,
      jobSummary: {
        total: jobs.length,
        running: jobs.filter((j) => j.running).length,
        failed: jobs.filter((j) => j.status === 'failed').length,
      },
    })
  })

  route.get('/jobs', async (c) => {
    const jobs = await loadMergedJobs()
    return c.json({ jobs })
  })

  return route
}
