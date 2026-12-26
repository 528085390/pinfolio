import { t } from '../../../i18n.js'
import { redactSecrets } from '../../../secrets/crypto.js'
import { parseStandalone, parseWatch } from '../domain/standalone.js'
import { summarizeWatch } from '../domain/push-watch.js'
import { resolveOutbound, validateOutboundForProbe } from '../domain/outbound.js'
import { TooManyRequestsError, ConflictError, NotFoundError, ValidationError } from '../../../shared/domain/errors.js'
import { pickLink } from '../domain/links.js'
import { buildMonitorPatch } from '../domain/patch.js'
import {
  generatePushToken,
  hashPushToken,
  PUSH_MIN_INTERVAL_MS,
  isPushTokenWellFormed,
  parsePushPayload,
  pruneRateMap,
} from '../domain/push.js'
import { toView } from '../domain/redact.js'
import type {
  OutboundSettingsRepository,
  MonitorBackupPort,
  MonitorEnginePort,
  MonitorMetadataPort,
  MonitorRepository,
} from '../domain/repositories.js'
import type { HeartbeatRow } from '../domain/types.js'
import { BEAT_WINDOW, buildMonitorsPayload, mapBeat } from './payload.js'

export interface MonitorsUseCasesDeps {
  store: MonitorRepository
  engine: MonitorEnginePort
  metadata: MonitorMetadataPort
  outbound?: OutboundSettingsRepository
  backup: MonitorBackupPort
}

export interface PushWriteResult {
  ok: boolean
  httpStatus: 200 | 400 | 403 | 404 | 413 | 429
  msg: string
}

export class MonitorsUseCases {
  private readonly lastAccepted = new Map<number, number>()

  constructor(private readonly deps: MonitorsUseCasesDeps) {}

  private previewTimes: number[] = []

  async preview(body: Record<string, unknown>) {
    const { row } = parseStandalone(body, true)
    const now = Date.now()
    this.previewTimes = this.previewTimes.filter(time => now - time < 60_000)
    if (this.previewTimes.length >= 10) {
      throw new TooManyRequestsError(t('试测过于频繁，请稍后重试'), {
        retryAfterSeconds: (this.previewTimes[0] + 60_000 - now) / 1000,
      })
    }
    this.previewTimes.push(now)
    try {
      if (!this.deps.engine.preview) throw new Error('Preview unavailable')
      const result = await this.deps.engine.preview(row)
      // HTTP reason phrase 与网络错误可能包含远端任意文本，仅返回状态码和固定说明。
      const http = row.type === 'http' && /^\d{3}\b/.exec(result.msg)
      const ok = result.status === 1
      const msg = http ? 'HTTP ' + http[0] : ok ? t('连接成功')
        : result.outbound?.result === 'blocked' ? t('出站配置不可用，已阻止探测') : t('连接失败或超时')
      return { ...result, ok, msg }
    } catch {
      return { ok: false, status: 0, ping: null, msg: t('连接失败或超时'),
        outbound: { mode: 'unknown', result: 'failed', version: null } }
    }
  }

  async createMonitor(body: Record<string, unknown>) {
    const { row, graceS } = parseStandalone(body)
    const { store, outbound, engine } = this.deps
    if ((await store.getAllMonitors()).some(m => m.name.trim() === row.name)) {
      throw new ConflictError(t('已经有同名观测项：{name}', { name: row.name }))
    }
    if (row.type !== 'push') {
      const global = await Promise.resolve().then(() => outbound?.getGlobalOutbound()).catch(() => null)
      if (!global || !validateOutboundForProbe(resolveOutbound(row.outbound_mode, global),
        row.type === 'port' ? 'port' : 'http').ok) {
        throw new ValidationError(t('出站配置不可用，已阻止探测'))
      }
    }
    const pushToken = row.type === 'push' ? generatePushToken() : undefined
    if (pushToken) row.push_token = hashPushToken(pushToken)
    const saved = await store.createStandalone(row, graceS)
    if (saved.type !== 'push') await engine.scheduleMonitor(saved.id)
    this.deps.backup.refreshSnapshot(store)
    return { ok: true, monitor: { ...toView({ ...saved, outboundMode: saved.outbound_mode }),
      group: saved.group_name, pushWatch: summarizeWatch(saved) }, pushToken }
  }

  async setWatch(id: number, body: Record<string, unknown>) {
    if (!Number.isSafeInteger(id) || id <= 0) throw new ValidationError(t('观测项 id 不合法'))
    const m = await this.deps.store.getMonitorById(id)
    if (!m) throw new NotFoundError(t('观测项不存在'))
    if (m.type !== 'push') throw new ValidationError(t('仅 Push 支持断报提醒'))
    const grace = parseWatch(body.enabled, body.graceS === undefined ? m.watch?.graceS : body.graceS)
    await this.deps.store.configureWatch(id, grace)
    return { ok: true }
  }

  async listMonitorsPayload() {
    return buildMonitorsPayload(this.deps.store, { metadata: this.deps.metadata })
  }

  async getMonitorDetail(id: number) {
    if (!Number.isInteger(id) || id <= 0) {
      throw new ValidationError(t('观测项 id 不合法'))
    }
    const monitor = await this.deps.store.getMonitorById(id)
    if (!monitor) throw new NotFoundError(t('观测项不存在'))

    const all = await this.deps.store.getAllMonitors()
    const names: Record<string, string> = {}
    for (const m of all) names[String(m.id)] = m.name

    const rawBeatsDesc = await this.deps.store.getRecentHeartbeats(id, BEAT_WINDOW)
    const beats = [...rawBeatsDesc].reverse().map(mapBeat)
    const latest = beats.length ? beats[beats.length - 1] : null

    return {
      monitor: { ...toView({ ...monitor, outboundMode: monitor.outbound_mode }, names), group: monitor.group_name, pushWatch: summarizeWatch(monitor) },
      latest,
      beats,
      action: this.deps.metadata.resolveAction({ id: monitor.id, name: monitor.name, type: monitor.type }),
      link: pickLink(this.deps.metadata.loadLinks(), { id: monitor.id, name: monitor.name }),
    }
  }

  async patchMonitor(id: number, body: Record<string, unknown>) {
    if (!Number.isInteger(id) || id <= 0) {
      throw new ValidationError(t('观测项 id 不合法'))
    }
    const monitor = await this.deps.store.getMonitorById(id)
    if (!monitor) throw new NotFoundError(t('观测项不存在'))

    const all = await this.deps.store.getAllMonitors()
    const allMap: Record<string, any> = {}
    const names: Record<string, string> = {}
    for (const m of all) {
      allMap[String(m.id)] = m
      names[String(m.id)] = m.name
    }

    const built = buildMonitorPatch(body, monitor, allMap)
    if ('error' in built) {
      if (built.status === 409) throw new ConflictError(built.error)
      throw new ValidationError(built.error)
    }

    const next = built.next
    await this.deps.store.updateMonitor(id, {
      name: next.name,
      description: next.description,
      interval: next.interval,
      timeout: next.timeout,
      maxretries: next.maxretries,
      retry_interval: next.retryInterval !== undefined ? next.retryInterval : (monitor.retry_interval ?? 5),
      show_msg: next.showMsg !== undefined ? (next.showMsg ? 1 : 0) : (monitor.show_msg ? 1 : 0),
      outbound_mode: next.outboundMode === 'follow' ? null : next.outboundMode,
      policy_json: next.policyJson,
    })

    if (names[String(id)]) names[String(id)] = String(next.name || '')
    await this.deps.engine.refreshSchedule()
    this.deps.backup.refreshSnapshot(this.deps.store)

    const updated = await this.deps.store.getMonitorById(id)
    return {
      ok: true,
      monitor: { ...toView({ ...updated, outboundMode: updated?.outbound_mode }, names), group: next.group_name || monitor.group_name },
    }
  }

  async pauseMonitor(id: number) {
    if (!Number.isInteger(id) || id <= 0) {
      throw new ValidationError(t('观测项 id 不合法'))
    }
    const monitor = await this.deps.store.getMonitorById(id)
    if (!monitor) throw new NotFoundError(t('观测项不存在'))

    await this.deps.store.setActive(id, false)
    this.deps.engine.cancelSchedule(id)
    this.deps.backup.refreshSnapshot(this.deps.store)
    return { ok: true, active: false }
  }

  async resumeMonitor(id: number) {
    if (!Number.isInteger(id) || id <= 0) {
      throw new ValidationError(t('观测项 id 不合法'))
    }
    const monitor = await this.deps.store.getMonitorById(id)
    if (!monitor) throw new NotFoundError(t('观测项不存在'))

    await this.deps.store.setActive(id, true)
    await this.deps.engine.scheduleMonitor(id)
    this.deps.backup.refreshSnapshot(this.deps.store)
    return { ok: true, active: true }
  }

  async deleteMonitor(id: number, confirmRaw: string) {
    if (!Number.isInteger(id) || id <= 0) {
      throw new ValidationError(t('观测项 id 不合法'))
    }
    const monitor = await this.deps.store.getMonitorById(id)
    if (!monitor) throw new NotFoundError(t('观测项不存在'))

    const confirm = String(confirmRaw || '').trim()
    const name = String(monitor.name || '').trim()
    if (confirm !== name) {
      throw new ValidationError(t('要删除必须把观测项名字原样输对（当前是「{name}」）', { name }))
    }

    const backup = await this.deps.backup.backupBeforeDelete()
    await this.deps.store.deleteMonitor(id)
    this.deps.engine.cancelSchedule(id)
    this.deps.backup.refreshSnapshot(this.deps.store)
    return { ok: true, backup }
  }

  async rotatePushToken(id: number) {
    if (!Number.isInteger(id) || id <= 0) {
      throw new ValidationError(t('观测项 id 不合法'))
    }
    const monitor = await this.deps.store.getMonitorById(id)
    if (!monitor || monitor.type !== 'push') {
      throw new NotFoundError(t('Push 观测项不存在'))
    }
    const token = await this.deps.store.rotatePushToken(id)
    if (!token) throw new NotFoundError(t('Push 观测项不存在'))
    this.lastAccepted.delete(id)
    return { ok: true, monitorId: id, token }
  }

  async checkMonitor(id: number) {
    if (!Number.isInteger(id) || id <= 0) {
      throw new ValidationError(t('观测项 id 不合法'))
    }
    const monitor = await this.deps.store.getMonitorById(id)
    if (!monitor) throw new NotFoundError(t('观测项不存在'))

    if (!monitor.active) {
      throw new ValidationError(t('这个观测项已暂停，先恢复再立即观测'))
    }

    const recipe = this.deps.metadata.resolveAction({ id, name: monitor.name, type: monitor.type })
    if (recipe.disabledReason) {
      throw new ValidationError(recipe.disabledReason)
    }

    const run = await this.deps.metadata.runRecipe(id, recipe, this.deps.engine)
    this.deps.backup.refreshSnapshot(this.deps.store)

    const last = await this.deps.store.getLatestHeartbeat(id)
    return {
      ok: run.ok,
      steps: run.steps,
      latest: last ? mapBeat(last) : null,
    }
  }

  /** Push 请求体读取前预检：格式校验 + 恒定时间令牌查库（拒绝 sha256: 明文冒充）。 */
  async findPushMonitorByToken(tokenRaw: string) {
    const token = String(tokenRaw || '').trim()
    if (!isPushTokenWellFormed(token)) return null
    const monitor = await this.deps.store.getMonitorByPushToken(token)
    if (!monitor || monitor.type !== 'push') return null
    return monitor
  }

  async recordPushHeartbeat(input: {
    token: string
    msg?: unknown
    status?: unknown
    ping?: unknown
    rawText?: string
    nowMs?: number
    minIntervalMs?: number
  }): Promise<PushWriteResult> {
    const monitor = await this.findPushMonitorByToken(input.token)
    if (!monitor) {
      return { ok: false, httpStatus: 404, msg: 'Monitor not found' }
    }
    if (!monitor.active) {
      return { ok: false, httpStatus: 403, msg: 'Monitor is paused' }
    }

    const current = input.nowMs ?? Date.now()
    const minIntervalMs = input.minIntervalMs ?? PUSH_MIN_INTERVAL_MS
    const previous = this.lastAccepted.get(monitor.id)
    if (previous !== undefined && current - previous < minIntervalMs) {
      return { ok: false, httpStatus: 429, msg: 'Too many requests' }
    }

    const parsed = parsePushPayload({
      msg: input.msg,
      status: input.status,
      ping: input.ping,
      rawText: input.rawText,
    })
    if (!parsed.ok) {
      return { ok: false, httpStatus: parsed.httpStatus, msg: parsed.msg }
    }

    const prevBeat = await this.deps.store.getLatestHeartbeat(monitor.id)
    const downCount =
      parsed.status === 1
        ? 0
        : (prevBeat && (prevBeat.status === 0 || prevBeat.status === 2)
            ? prevBeat.down_count
            : 0) + 1

    const beat: Omit<HeartbeatRow, 'id'> = {
      monitor_id: monitor.id,
      status: parsed.status,
      ping: parsed.ping,
      msg: redactSecrets(parsed.msg.replaceAll(input.token, '***').replaceAll('\0', '')),
      time: new Date(current).toISOString(),
      duration: parsed.ping ?? 0,
      down_count: downCount,
    }

    const beatId = await this.deps.store.receivePush(beat, input.token)
    if (beatId === null) return { ok: false, httpStatus: 404, msg: 'Monitor not found' }
    pruneRateMap(this.lastAccepted, current, minIntervalMs)
    this.lastAccepted.set(monitor.id, current)
    this.deps.engine.notifyBeat(monitor.id, { id: beatId, ...beat })

    return { ok: true, httpStatus: 200, msg: 'Heartbeat recorded' }
  }
}
