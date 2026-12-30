import type {
  BackgroundJobDefinition,
  BackgroundJobSnapshot,
  BackgroundJobStatus,
  BackgroundJobsStore,
  SchedulerStopOptions,
  SchedulerStopResult,
  TaskScheduler,
} from '../domain/scheduler.js'
import { logger as defaultLogger, sanitizeString, type Logger } from './logger.js'

export const CONSECUTIVE_FAILURE_ALERT_THRESHOLD = 3

interface JobEntry {
  readonly def: BackgroundJobDefinition
  status: BackgroundJobStatus
  running: boolean
  activeRun: Promise<void> | null
  abortController: AbortController | null
  initialTimer: ReturnType<typeof setTimeout> | null
  intervalTimer: ReturnType<typeof setInterval> | null
  lastStartedAt: string | null
  lastFinishedAt: string | null
  lastSuccessAt: string | null
  lastDurationMs: number | null
  lastError: string | null
  consecutiveFailures: number
  runCount: number
  skippedCount: number
}

export interface SchedulerOptions {
  readonly store?: BackgroundJobsStore
  readonly onError?: (jobName: string, err: unknown) => void
  readonly nowIso?: () => string
  readonly logger?: Logger
}

/**
 * 统一后台任务调度器实现：
 * - 幂等启动：重复调用 start() 为 no-op，绝不创建重复定时器；
 * - 单飞防重入：同一任务上一轮未完成时自动跳过新触发（skippedCount++）；
 * - 异常隔离：捕获所有同步/异步错误，更新失败计数，绝不触发 unhandledRejection；
 * - 优雅停机：stop() 清理全部定时器、触发 AbortSignal，并在 drainTimeoutMs 内等待排空；
 * - 状态持久化：best-effort 写入注入的 BackgroundJobsStore，持久化异常绝不反噬主流程。
 */
export class Scheduler implements TaskScheduler {
  private readonly jobs = new Map<string, JobEntry>()
  private readonly store?: BackgroundJobsStore
  private readonly onError?: (jobName: string, err: unknown) => void
  private readonly nowIso: () => string
  private readonly log: Logger
  private started = false
  private stopping = false

  constructor(opts: SchedulerOptions = {}) {
    this.store = opts.store
    this.onError = opts.onError
    this.nowIso = opts.nowIso ?? (() => new Date().toISOString())
    this.log = (opts.logger ?? defaultLogger).child('scheduler')
  }

  register(job: BackgroundJobDefinition): void {
    const name = job.name.trim()
    if (!name) throw new Error('Background job name must not be empty')
    if (!Number.isFinite(job.intervalMs) || job.intervalMs <= 0) {
      throw new Error(`Background job "${name}" intervalMs must be > 0`)
    }
    if (this.jobs.has(name)) {
      throw new Error(`Background job "${name}" is already registered`)
    }
    const entry: JobEntry = {
      def: { ...job, name },
      status: 'idle',
      running: false,
      activeRun: null,
      abortController: null,
      initialTimer: null,
      intervalTimer: null,
      lastStartedAt: null,
      lastFinishedAt: null,
      lastSuccessAt: null,
      lastDurationMs: null,
      lastError: null,
      consecutiveFailures: 0,
      runCount: 0,
      skippedCount: 0,
    }
    this.jobs.set(name, entry)
    if (this.started && !this.stopping) {
      this.scheduleEntry(entry)
    }
  }

  start(): void {
    if (this.started) return
    this.started = true
    this.stopping = false
    for (const entry of this.jobs.values()) {
      this.scheduleEntry(entry)
    }
  }

  private scheduleEntry(entry: JobEntry): void {
    this.clearTimers(entry)
    if (entry.def.nextDelayMs) {
      entry.initialTimer = setTimeout(() => {
        entry.initialTimer = null
        if (this.stopping) return
        this.scheduleEntry(entry)
        void this.trigger(entry)
      }, entry.def.nextDelayMs(new Date()))
      entry.initialTimer.unref?.()
      return
    }
    const delay = entry.def.initialDelayMs
    if (delay !== undefined && delay >= 0) {
      entry.initialTimer = setTimeout(() => {
        entry.initialTimer = null
        if (!this.stopping) void this.trigger(entry)
      }, delay)
      ;(entry.initialTimer as { unref?: () => void }).unref?.()
    }
    entry.intervalTimer = setInterval(() => {
      if (!this.stopping) void this.trigger(entry)
    }, entry.def.intervalMs)
    ;(entry.intervalTimer as { unref?: () => void }).unref?.()
  }

  private clearTimers(entry: JobEntry): void {
    if (entry.initialTimer !== null) {
      clearTimeout(entry.initialTimer)
      entry.initialTimer = null
    }
    if (entry.intervalTimer !== null) {
      clearInterval(entry.intervalTimer)
      entry.intervalTimer = null
    }
  }

  private persistBestEffort(entry: JobEntry): Promise<void> {
    if (!this.store) return Promise.resolve()
    const record = {
      jobName: entry.def.name,
      status: entry.status,
      lastStartedAt: entry.lastStartedAt,
      lastFinishedAt: entry.lastFinishedAt,
      lastError: entry.lastError,
      meta: {
        intervalMs: entry.def.intervalMs,
        consecutiveFailures: entry.consecutiveFailures,
        runCount: entry.runCount,
        skippedCount: entry.skippedCount,
        lastSuccessAt: entry.lastSuccessAt,
        lastDurationMs: entry.lastDurationMs,
      },
    }
    return Promise.resolve()
      .then(() => this.store!.upsert(record))
      .catch((err) => {
        this.reportError(entry.def.name, err)
      })
  }

  private reportError(jobName: string, err: unknown): void {
    if (this.onError) {
      try {
        this.onError(jobName, err)
      } catch {
        // 忽略错误回调自身抛出的异常
      }
    } else {
      this.log.warn('job.error', {
        job: jobName,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  private trigger(entry: JobEntry): Promise<boolean> {
    if (this.stopping) return Promise.resolve(false)
    if (entry.running) {
      entry.skippedCount += 1
      return Promise.resolve(false)
    }

    entry.running = true
    entry.status = 'running'
    entry.runCount += 1
    entry.lastStartedAt = this.nowIso()
    const controller = new AbortController()
    entry.abortController = controller

    let runPromise: Promise<void> | null = null
    const startedMs = Date.now()
    runPromise = (async () => {
      await this.persistBestEffort(entry)
      try {
        await entry.def.run(controller.signal)
        const finishedIso = this.nowIso()
        const durationMs = Date.now() - startedMs
        entry.status = 'succeeded'
        entry.lastError = null
        entry.consecutiveFailures = 0
        entry.lastSuccessAt = finishedIso
        entry.lastDurationMs = durationMs
        this.log.info('job.completed', {
          job: entry.def.name,
          durationMs,
          result: 'ok',
        })
      } catch (err) {
        entry.status = 'failed'
        entry.consecutiveFailures += 1
        entry.lastError = sanitizeString(err instanceof Error ? err.message : String(err))
        const durationMs = Date.now() - startedMs
        entry.lastDurationMs = durationMs
        this.log.warn('job.failed', {
          job: entry.def.name,
          durationMs,
          consecutiveFailures: entry.consecutiveFailures,
          error: entry.lastError,
          result: 'error',
        })
        if (entry.consecutiveFailures >= CONSECUTIVE_FAILURE_ALERT_THRESHOLD) {
          this.log.error('job.consecutive_failures', {
            job: entry.def.name,
            durationMs,
            consecutiveFailures: entry.consecutiveFailures,
            error: entry.lastError,
            result: 'alert',
          })
        }
        this.reportError(entry.def.name, err)
      } finally {
        entry.running = false
        entry.lastFinishedAt = this.nowIso()
        if (entry.abortController === controller) {
          entry.abortController = null
        }
        await this.persistBestEffort(entry)
        if (entry.activeRun === runPromise) {
          entry.activeRun = null
        }
      }
    })()

    entry.activeRun = runPromise
    return runPromise.then(() => true)
  }

  runNow(name: string): Promise<boolean> {
    const entry = this.jobs.get(name)
    if (!entry) return Promise.resolve(false)
    return this.trigger(entry)
  }

  async stop(opts: SchedulerStopOptions = {}): Promise<SchedulerStopResult> {
    this.stopping = true
    this.started = false
    const drainTimeoutMs = Math.max(0, opts.drainTimeoutMs ?? 5000)

    const active: Array<{ name: string; promise: Promise<void> }> = []
    for (const entry of this.jobs.values()) {
      this.clearTimers(entry)
      if (entry.abortController) {
        try {
          entry.abortController.abort()
        } catch {
          // ignore
        }
      }
      if (entry.activeRun) {
        active.push({ name: entry.def.name, promise: entry.activeRun })
      }
    }

    if (!active.length) {
      return { drained: true, pendingJobs: [] }
    }

    const done = new Set<string>()
    const allSettled = Promise.all(
      active.map((item) => item.promise.then(() => { done.add(item.name) }, () => { done.add(item.name) })),
    )

    if (drainTimeoutMs === 0) {
      return {
        drained: false,
        pendingJobs: active.map((a) => a.name).filter((n) => !done.has(n)),
      }
    }

    let timeoutHandle: ReturnType<typeof setTimeout> | null = null
    const timedOut = await Promise.race([
      allSettled.then(() => false),
      new Promise<boolean>((resolve) => {
        timeoutHandle = setTimeout(() => resolve(true), drainTimeoutMs)
        ;(timeoutHandle as { unref?: () => void }).unref?.()
      }),
    ])
    if (timeoutHandle !== null) clearTimeout(timeoutHandle)

    if (!timedOut) {
      return { drained: true, pendingJobs: [] }
    }
    const pendingJobs = active.map((a) => a.name).filter((n) => !done.has(n))
    return { drained: pendingJobs.length === 0, pendingJobs }
  }

  getSnapshots(): BackgroundJobSnapshot[] {
    return [...this.jobs.values()].map((e) => ({
      name: e.def.name,
      status: e.status,
      running: e.running,
      intervalMs: e.def.intervalMs,
      lastStartedAt: e.lastStartedAt,
      lastFinishedAt: e.lastFinishedAt,
      lastSuccessAt: e.lastSuccessAt,
      lastDurationMs: e.lastDurationMs,
      lastError: e.lastError,
      consecutiveFailures: e.consecutiveFailures,
      runCount: e.runCount,
      skippedCount: e.skippedCount,
    }))
  }
}
