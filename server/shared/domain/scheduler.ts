/**
 * 统一后台任务调度器与运行态持久化纯领域契约。
 * 零框架、零数据库依赖。
 */

export type BackgroundJobStatus = 'idle' | 'running' | 'succeeded' | 'failed'

export interface BackgroundJobDefinition {
  readonly name: string
  readonly intervalMs: number
  readonly initialDelayMs?: number
  /** 按本地日历调度时取代固定间隔计时，每次触发前重新计算下一次等待时间。 */
  readonly nextDelayMs?: (now: Date) => number
  run(signal: AbortSignal): Promise<void> | void
}

export interface BackgroundJobSnapshot {
  readonly name: string
  readonly status: BackgroundJobStatus
  readonly running: boolean
  readonly intervalMs: number
  readonly lastStartedAt: string | null
  readonly lastFinishedAt: string | null
  readonly lastSuccessAt?: string | null
  readonly lastDurationMs?: number | null
  readonly lastError: string | null
  readonly consecutiveFailures: number
  readonly runCount: number
  readonly skippedCount: number
}

export interface BackgroundJobRecord {
  readonly jobName: string
  readonly status: BackgroundJobStatus
  readonly leaseOwner?: string | null
  readonly leaseExpiresAt?: string | null
  readonly lastStartedAt: string | null
  readonly lastFinishedAt: string | null
  readonly lastSuccessAt?: string | null
  readonly lastDurationMs?: number | null
  readonly lastError: string | null
  readonly meta: Record<string, unknown>
}

export interface BackgroundJobsStore {
  upsert(record: BackgroundJobRecord): Promise<void>
  listAll(): Promise<BackgroundJobRecord[]>
}

export interface SchedulerStopOptions {
  readonly drainTimeoutMs?: number
}

export interface SchedulerStopResult {
  readonly drained: boolean
  readonly pendingJobs: readonly string[]
}

export interface TaskScheduler {
  register(job: BackgroundJobDefinition): void
  start(): void
  stop(opts?: SchedulerStopOptions): Promise<SchedulerStopResult>
  runNow(name: string): Promise<boolean>
  getSnapshots(): BackgroundJobSnapshot[]
}
