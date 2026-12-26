import { t } from '../../../i18n.js'
import { redactLogText } from '../../../secrets/crypto.js'
import { resolveOutbound, validateOutboundForProbe } from '../domain/outbound.js'
import { evaluatePolicy, extractPolicyMonitorDeps, type PolicyContext } from '../domain/policy.js'
import type { MaybePromise, MonitorEnginePort, MonitorProbePort, MonitorRepository } from '../domain/repositories.js'
import type { HeartbeatRow, MonitorRow, OutboundConfig, ProbeResult } from '../domain/types.js'

export interface MonitorEngineOptions {
  store: MonitorRepository
  probe: MonitorProbePort
  getGlobalOutbound?: () => MaybePromise<OutboundConfig>
  onBeat?: (monitorId: number, beat: HeartbeatRow) => void
  maxConcurrency?: number
}

let globalEngineInstance: MonitorEnginePort | null = null

function outboundFields(result?: ProbeResult) {
  return {
    outbound_mode: result?.outbound?.mode ?? 'unknown',
    outbound_result: result?.outbound?.result ?? 'n/a',
    outbound_version: result?.outbound?.version ?? null,
  }
}

export function setGlobalEngine(engine: MonitorEnginePort | null): void {
  globalEngineInstance = engine
}

export function getGlobalEngine(): MonitorEnginePort | null {
  return globalEngineInstance
}

export class MonitorEngine implements MonitorEnginePort {
  private store: MonitorRepository
  private probePort: MonitorProbePort
  private getGlobalOutbound: () => MaybePromise<OutboundConfig>
  private onBeat?: (monitorId: number, beat: HeartbeatRow) => void
  private maxConcurrency: number

  private running = false
  private activeProbes = 0
  private queue: Array<() => void> = []
  private scheduleTimers = new Map<number, NodeJS.Timeout>()
  private retryCounters = new Map<number, number>()
  private pruneTimer: NodeJS.Timeout | null = null

  constructor(options: MonitorEngineOptions) {
    this.store = options.store
    this.probePort = options.probe
    this.getGlobalOutbound =
      options.getGlobalOutbound ?? (() => ({ mode: 'direct', proxy: null }))
    this.onBeat = options.onBeat
    this.maxConcurrency = options.maxConcurrency ?? 6
    setGlobalEngine(this)
  }

  isRunning(): boolean {
    return this.running
  }

  private async runWithConcurrencyLimit<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.activeProbes < this.maxConcurrency && this.queue.length === 0) {
      this.activeProbes++
    } else {
      await new Promise<void>((resolve, reject) => {
        const enter = () => {
          signal?.removeEventListener('abort', cancel)
          resolve()
        }
        const cancel = () => {
          const index = this.queue.indexOf(enter)
          if (index >= 0) this.queue.splice(index, 1)
          reject(signal?.reason)
        }
        this.queue.push(enter)
        signal?.addEventListener('abort', cancel, { once: true })
      })
    }

    try {
      return await fn()
    } finally {
      const next = this.queue.shift()
      if (next) {
        next()
      } else {
        this.activeProbes--
      }
    }
  }

  async notifyBeat(monitorId: number, beat: HeartbeatRow): Promise<void> {
    if (this.onBeat) {
      try {
        await this.onBeat(monitorId, beat)
      } catch (err) {
        console.error(`[MonitorEngine] onBeat subscriber error for #${monitorId}:`, redactLogText(err))
      }
    }
  }

  private schedulePruning(): void {
    if (this.pruneTimer) return

    const schedule = (delayMs: number) => {
      this.pruneTimer = setTimeout(() => {
        void (async () => {
          try {
            const deleted = await this.store.pruneHeartbeats(7)
            if (deleted > 0) {
              console.log(`[MonitorEngine] Pruned ${deleted} expired heartbeats (>7 days)`)
            }
          } catch (err) {
            console.error('[MonitorEngine] Heartbeat pruning error:', redactLogText(err))
          }
          if (this.pruneTimer) schedule(24 * 60 * 60 * 1000)
        })()
      }, delayMs)
      this.pruneTimer.unref?.()
    }

    schedule(5000)
  }

  start(): void | Promise<void> {
    this.schedulePruning()
    if (this.running) return
    this.running = true

    const scheduleAll = (monitors: MonitorRow[]) => {
      if (!this.running) return
      for (const monitor of monitors) {
        if (monitor.type === 'push') continue
        const initialDelayMs = Math.floor(Math.random() * 4000) + 1000
        this.scheduleNext(monitor.id, initialDelayMs)
      }
    }

    const res = this.store.getAllMonitors(true)
    if (res instanceof Promise) {
      return res.then(scheduleAll).catch((err) => {
        console.error('[MonitorEngine] start() failed to load monitors:', redactLogText(err))
      })
    }
    scheduleAll(res)
  }

  stop(): void {
    if (this.pruneTimer) {
      clearTimeout(this.pruneTimer)
      this.pruneTimer = null
    }
    this.running = false
    for (const timer of this.scheduleTimers.values()) {
      clearTimeout(timer)
    }
    this.scheduleTimers.clear()
    this.retryCounters.clear()
  }

  refreshSchedule(): void | Promise<void> {
    if (!this.running) return

    const apply = (monitors: MonitorRow[]) => {
      if (!this.running) return
      const activeMap = new Map<number, MonitorRow>()

      for (const m of monitors) {
        if (m.active && m.type !== 'push') {
          activeMap.set(m.id, m)
          if (!this.scheduleTimers.has(m.id)) {
            this.scheduleNext(m.id, 1000)
          }
        }
      }

      for (const [id, timer] of this.scheduleTimers.entries()) {
        if (!activeMap.has(id)) {
          clearTimeout(timer)
          this.scheduleTimers.delete(id)
          this.retryCounters.delete(id)
        }
      }
    }

    const res = this.store.getAllMonitors(false)
    if (res instanceof Promise) {
      return res.then(apply).catch((err) => {
        console.error('[MonitorEngine] refreshSchedule() failed to load monitors:', redactLogText(err))
      })
    }
    apply(res)
  }

  cancelSchedule(monitorId: number): void {
    const timer = this.scheduleTimers.get(monitorId)
    if (timer) {
      clearTimeout(timer)
      this.scheduleTimers.delete(monitorId)
      this.retryCounters.delete(monitorId)
    }
  }

  scheduleMonitor(monitorId: number, delayMs = 1000): void | Promise<void> {
    const apply = (monitor: MonitorRow | null) => {
      if (!monitor || !monitor.active || monitor.type === 'push') return
      this.scheduleNext(monitorId, delayMs)
    }
    const res = this.store.getMonitorById(monitorId)
    if (res instanceof Promise) {
      return res.then(apply).catch((err) => {
        console.error(`[MonitorEngine] scheduleMonitor(#${monitorId}) failed:`, redactLogText(err))
      })
    }
    apply(res)
  }

  private scheduleNext(monitorId: number, delayMs: number): void {
    const existing = this.scheduleTimers.get(monitorId)
    if (existing) clearTimeout(existing)

    const timer = setTimeout(() => {
      if (!this.running) return
      void this.executeSingleProbe(monitorId).catch((err) => {
        console.error('[monitor] probe cycle failed:', redactLogText(err))
      })
    }, delayMs)

    this.scheduleTimers.set(monitorId, timer)
  }

  // 复用真实出口解析和探针，绕开所有心跳、重试与通知路径。
  async preview(monitor: MonitorRow): Promise<ProbeResult> {
    const expires = Date.now() + 8000
    const controller = new AbortController()
    const signal = controller.signal
    const timer = setTimeout(() => controller.abort(new Error('timeout')), 8000)
    try {
      return await this.runWithConcurrencyLimit(() => {
        signal.throwIfAborted()
        // 即使出站设置读取尚未返回，也按时释放并发槽。迟到的读取不能再启动探针。
        return Promise.race([
          this.executeProbe(monitor, { expires, signal }),
          new Promise<never>((_, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          }),
        ])
      }, signal)
    } finally {
      clearTimeout(timer)
    }
  }

  private async executeProbe(monitor: MonitorRow, preview?: { expires: number; signal: AbortSignal }): Promise<ProbeResult> {
    if (preview && (preview.signal.aborted || Date.now() >= preview.expires)) throw new Error('timeout')
    let globalOutbound: OutboundConfig
    try {
      globalOutbound = await this.getGlobalOutbound()
    } catch (err) {
      // P0 安全红线：严禁读取全局出站配置异常时静默降级为 direct！
      const msg = 'Outbound settings unavailable'
      console.error(`[MonitorEngine] 读取全局出站配置失败，已阻止 #${monitor.id} 探测:`, msg)
      return {
        status: 0,
        ping: null,
        msg: t('读取全局出站配置失败，已阻止直连：{msg}', { msg }),
        outbound: { mode: 'unknown', result: 'blocked', version: null },
      }
    }
    const outbound = resolveOutbound(monitor.outbound_mode, globalOutbound)
    const check = validateOutboundForProbe(
      outbound,
      monitor.type === 'ssh' ? 'ssh' : monitor.type === 'port' ? 'port' : 'http',
    )
    if (!check.ok) {
      return {
        status: 0,
        ping: null,
        msg: check.error,
        outbound: { mode: check.mode, result: 'blocked', version: check.version },
      }
    }

    if (preview) {
      preview.signal.throwIfAborted()
      const remaining = (preview.expires - Date.now()) / 1000
      if (remaining <= 0) throw new Error('timeout')
      monitor = { ...monitor, timeout: Math.min(monitor.timeout, remaining) }
    }
    const result = await this.probePort.probe(monitor, outbound, preview?.signal)
    return {
      ...result,
      msg: redactLogText(result.msg),
      outbound: {
        mode: check.mode,
        result: result.outbound?.result === 'blocked' ? 'blocked' : result.status === 1 ? 'ok' : 'failed',
        version: check.version,
      },
    }
  }

  async probeNow(monitorId: number): Promise<ProbeResult> {
    const monitor = await this.store.getMonitorById(monitorId)
    if (!monitor) {
      return {
        status: 0,
        ping: null,
        msg: `Monitor #${monitorId} not found`,
      }
    }

    const result = await this.runWithConcurrencyLimit(() => this.executeProbe(monitor))

    const prevBeat = await this.store.getLatestHeartbeat(monitorId)
    const downCount =
      result.status === 1
        ? 0
        : (prevBeat && (prevBeat.status === 0 || prevBeat.status === 2)
            ? prevBeat.down_count
            : 0) + 1

    const beat: Omit<HeartbeatRow, 'id'> = {
      monitor_id: monitorId,
      status: result.status,
      ping: result.ping,
      msg: result.msg,
      time: new Date().toISOString(),
      duration: result.ping ?? 0,
      down_count: downCount,
      ...outboundFields(result),
    }

    const beatId = await this.store.recordHeartbeat(beat)
    await this.notifyBeat(monitorId, { id: beatId, ...beat })

    return result
  }

  private async executeSingleProbe(monitorId: number): Promise<void> {
    try {
      const monitor = await this.store.getMonitorById(monitorId)
      if (!monitor || !monitor.active) {
        this.cancelSchedule(monitorId)
        return
      }

      const prevBeat = await this.store.getLatestHeartbeat(monitorId)
      const monitorsStatus: Record<number, number> = {}
      const deps = extractPolicyMonitorDeps(monitor.policy_json)

      if (deps.ids.length > 0 || deps.names.length > 0) {
        const depIds = new Set(deps.ids.filter((id) => id !== monitorId))
        if (deps.names.length > 0) {
          const wantedNames = new Set(deps.names)
          for (const m of await this.store.getAllMonitors(false)) {
            if (m.id !== monitorId && wantedNames.has(m.name)) depIds.add(m.id)
          }
        }
        if (depIds.size > 0) {
          const latestMap = await this.store.getLatestHeartbeats([...depIds])
          for (const [id, hb] of latestMap.entries()) monitorsStatus[id] = hb.status
        }
      }

      const ctx: PolicyContext = {
        now: new Date(),
        selfStatus: prevBeat?.status,
        selfDownCount: prevBeat?.down_count,
        selfPingMs: prevBeat?.ping,
        monitorsStatus,
      }

      const policyEval = evaluatePolicy(monitor.policy_json, monitor.interval, ctx)

      if (!policyEval.gate) {
        const beat: Omit<HeartbeatRow, 'id'> = {
          monitor_id: monitorId,
          status: policyEval.status ?? 3,
          ping: null,
          msg: policyEval.reason || 'MAINTENANCE',
          time: new Date().toISOString(),
          duration: 0,
          down_count: prevBeat?.down_count ?? 0,
          ...outboundFields(),
        }
        const beatId = await this.store.recordHeartbeat(beat)
        await this.notifyBeat(monitorId, { id: beatId, ...beat })

        const current = await this.store.getMonitorById(monitorId)
        if (this.running && current?.active) {
          this.scheduleNext(monitorId, policyEval.interval * 1000)
        }
        return
      }

      const result = await this.runWithConcurrencyLimit(() => this.executeProbe(monitor))

      if (result.status === 1) {
        this.retryCounters.set(monitorId, 0)

        const beat: Omit<HeartbeatRow, 'id'> = {
          monitor_id: monitorId,
          status: 1,
          ping: result.ping,
          msg: result.msg,
          time: new Date().toISOString(),
          duration: result.ping ?? 0,
          down_count: 0,
          ...outboundFields(result),
        }
        const beatId = await this.store.recordHeartbeat(beat)
        await this.notifyBeat(monitorId, { id: beatId, ...beat })

        const current = await this.store.getMonitorById(monitorId)
        if (this.running && current?.active) {
          this.scheduleNext(monitorId, policyEval.interval * 1000)
        }
      } else {
        const retries = this.retryCounters.get(monitorId) ?? 0
        const maxRetries = monitor.maxretries ?? 0
        const downCount =
          (prevBeat && (prevBeat.status === 0 || prevBeat.status === 2)
            ? prevBeat.down_count
            : 0) + 1

        if (maxRetries > 0 && retries < maxRetries) {
          this.retryCounters.set(monitorId, retries + 1)
          const beat: Omit<HeartbeatRow, 'id'> = {
            monitor_id: monitorId,
            status: 2,
            ping: result.ping,
            msg: result.msg,
            time: new Date().toISOString(),
            duration: result.ping ?? 0,
            down_count: downCount,
            ...outboundFields(result),
          }
          const beatId = await this.store.recordHeartbeat(beat)
          await this.notifyBeat(monitorId, { id: beatId, ...beat })

          const current = await this.store.getMonitorById(monitorId)
          if (this.running && current?.active) {
            const rawRetrySec = Number(current.retry_interval)
            const retrySec = Number.isFinite(rawRetrySec) && rawRetrySec > 0
              ? Math.min(3600, Math.max(1, Math.round(rawRetrySec)))
              : 5
            this.scheduleNext(monitorId, retrySec * 1000)
          }
        } else {
          this.retryCounters.set(monitorId, Math.max(retries, maxRetries))
          const beat: Omit<HeartbeatRow, 'id'> = {
            monitor_id: monitorId,
            status: 0,
            ping: result.ping,
            msg: result.msg,
            time: new Date().toISOString(),
            duration: result.ping ?? 0,
            down_count: downCount,
            ...outboundFields(result),
          }
          const beatId = await this.store.recordHeartbeat(beat)
          await this.notifyBeat(monitorId, { id: beatId, ...beat })

          const current = await this.store.getMonitorById(monitorId)
          if (this.running && current?.active) {
            this.scheduleNext(monitorId, policyEval.interval * 1000)
          }
        }
      }
    } catch (err) {
      console.error(`[MonitorEngine] Error executing probe for #${monitorId}:`, redactLogText(err))
      try {
        const current = await this.store.getMonitorById(monitorId)
        if (this.running && current?.active) {
          this.scheduleNext(monitorId, (current.interval || 60) * 1000)
        }
      } catch (readErr) {
        console.error(`[MonitorEngine] Failed to reload #${monitorId} after error, backing off 60s:`, redactLogText(readErr))
        if (this.running) {
          this.scheduleNext(monitorId, 60_000)
        }
      }
    }
  }
}
