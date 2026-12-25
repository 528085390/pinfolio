import { Hono } from 'hono'
import type { DatabaseSync } from 'node:sqlite'
import { t } from '../i18n.js'
import { loadLinks, pickLink } from './links.js'
import { resolveAction } from './actions.js'
import { runRecipe } from './runner.js'
import { buildMonitorsPayload, mapBeat, BEAT_WINDOW } from './payload.js'
import { buildMonitorPatch } from './patch.js'
import { toView } from './redact.js'
import { backupPinboardDb, refreshMonitorSnapshot } from './backup.js'
import {
  PUSH_MAX_BODY_BYTES,
  PUSH_MIN_INTERVAL_MS,
  isPushTokenWellFormed,
  parsePushPayload,
  pruneRateMap,
} from './push.js'
import type { MonitorStore } from './store.js'
import type { MonitorEngine } from './engine.js'
import type { HeartbeatRow } from './types.js'

export function isJsonContentType(ct?: string | null): boolean {
  if (!ct) return false
  return ct.toLowerCase().includes('application/json')
}

export function kumaErrorStatus(e: any): 404 | 502 {
  const msg = String(e?.message || '')
  if (e?.code === 'notfound' || /not found|Cannot read properties of null|不存在|没找到/i.test(msg)) return 404
  return 502
}

export interface MonitorsRouteOptions {
  db: DatabaseSync
  store: MonitorStore
  engine: MonitorEngine
}

export interface PushRouteOptions {
  store: MonitorStore
  engine: MonitorEngine
  /** 可注入时钟做频率限制单测 */
  now?: () => number
  minIntervalMs?: number
}

export function createMonitorsRoute(options: MonitorsRouteOptions): Hono {
  const { db, store, engine } = options
  const app = new Hono()

  /* ---------------- GET /: 全部监控项列表 ---------------- */
  app.get('/', (c) => {
    try {
      const payload = buildMonitorsPayload(store)
      return c.json(payload)
    } catch (e: any) {
      return c.json({ error: t('读取观测项失败：{msg}', { msg: String(e?.message || e) }) }, 500)
    }
  })

  /* ---------------- GET /meta: 观测台元信息 ---------------- */
  // 必须排在 /:id 之前
  app.get('/meta', (c) => {
    return c.json({
      configured: true,
      flavor: 'fork',
      url: 'http://127.0.0.1:7788',
    })
  })

  /* ---------------- GET /:id: 单项详情 ---------------- */
  app.get('/:id', (c) => {
    const id = Number(c.req.param('id'))
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: t('观测项 id 不合法') }, 400)
    }

    const monitor = store.getMonitorById(id)
    if (!monitor) {
      return c.json({ error: t('观测项不存在') }, 404)
    }

    const all = store.getAllMonitors()
    const names: Record<string, string> = {}
    for (const m of all) names[String(m.id)] = m.name

    const rawBeatsDesc = store.getRecentHeartbeats(id, BEAT_WINDOW)
    const beats = [...rawBeatsDesc].reverse().map(mapBeat)
    const latest = beats.length ? beats[beats.length - 1] : null

    return c.json({
      monitor: { ...toView({ ...monitor, outboundMode: monitor.outbound_mode }, names), group: monitor.group_name },
      latest,
      beats,
      action: resolveAction({ id: monitor.id, name: monitor.name, type: monitor.type }),
      link: pickLink(loadLinks(), { id: monitor.id, name: monitor.name }),
    })
  })

  /* ---------------- PATCH /:id: 更新监控项 ---------------- */
  app.patch('/:id', async (c) => {
    const id = Number(c.req.param('id'))
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: t('观测项 id 不合法') }, 400)
    }
    if (!isJsonContentType(c.req.header('content-type'))) {
      return c.json({ error: t('写操作必须用 application/json') }, 415)
    }

    let body: Record<string, unknown>
    try {
      body = (await c.req.json()) as Record<string, unknown>
    } catch {
      return c.json({ error: t('请求体不是合法 JSON') }, 400)
    }
    if (!body || typeof body !== 'object') {
      return c.json({ error: t('请求体不是合法 JSON') }, 400)
    }

    const monitor = store.getMonitorById(id)
    if (!monitor) {
      return c.json({ error: t('观测项不存在') }, 404)
    }

    const all = store.getAllMonitors()
    const allMap: Record<string, any> = {}
    const names: Record<string, string> = {}
    for (const m of all) {
      allMap[String(m.id)] = m
      names[String(m.id)] = m.name
    }

    const built = buildMonitorPatch(body, monitor, allMap)
    if ('error' in built) {
      return c.json({ error: built.error }, built.status)
    }

    const next = built.next
    store.updateMonitor(id, {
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
    engine.refreshSchedule()
    refreshMonitorSnapshot(store)

    const updated = store.getMonitorById(id)
    return c.json({
      ok: true,
      monitor: { ...toView({ ...updated, outboundMode: updated?.outbound_mode }, names), group: next.group_name || monitor.group_name },
    })
  })

  /* ---------------- POST /:id/pause: 暂停监控项 ---------------- */
  app.post('/:id/pause', (c) => {
    const id = Number(c.req.param('id'))
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: t('观测项 id 不合法') }, 400)
    }
    const ct = c.req.header('content-type')
    if (ct && !isJsonContentType(ct)) {
      return c.json({ error: t('写操作必须用 application/json') }, 415)
    }

    const monitor = store.getMonitorById(id)
    if (!monitor) {
      return c.json({ error: t('观测项不存在') }, 404)
    }

    store.updateMonitor(id, { active: 0 })
    engine.cancelSchedule(id)
    refreshMonitorSnapshot(store)
    return c.json({ ok: true, active: false })
  })

  /* ---------------- POST /:id/resume: 恢复监控项 ---------------- */
  app.post('/:id/resume', (c) => {
    const id = Number(c.req.param('id'))
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: t('观测项 id 不合法') }, 400)
    }
    const ct = c.req.header('content-type')
    if (ct && !isJsonContentType(ct)) {
      return c.json({ error: t('写操作必须用 application/json') }, 415)
    }

    const monitor = store.getMonitorById(id)
    if (!monitor) {
      return c.json({ error: t('观测项不存在') }, 404)
    }

    store.updateMonitor(id, { active: 1 })
    engine.scheduleMonitor(id)
    refreshMonitorSnapshot(store)
    return c.json({ ok: true, active: true })
  })

  /* ---------------- DELETE /:id: 删除监控项 ---------------- */
  app.delete('/:id', (c) => {
    const id = Number(c.req.param('id'))
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: t('观测项 id 不合法') }, 400)
    }
    const ct = c.req.header('content-type')
    if (ct && !isJsonContentType(ct)) {
      return c.json({ error: t('写操作必须用 application/json') }, 415)
    }

    const monitor = store.getMonitorById(id)
    if (!monitor) {
      return c.json({ error: t('观测项不存在') }, 404)
    }

    const confirm = String(c.req.query('confirm') || '').trim()
    const name = String(monitor.name || '').trim()
    if (confirm !== name) {
      return c.json({ error: t('要删除必须把观测项名字原样输对（当前是「{name}」）', { name }) }, 400)
    }

    const backup = backupPinboardDb(db)
    store.deleteMonitor(id)
    engine.cancelSchedule(id)
    refreshMonitorSnapshot(store)
    return c.json({ ok: true, backup })
  })

  /* ---------------- POST /:id/push-token: 签发/轮换独立 Push 令牌 ---------------- */
  // 需要登录（/api/* 走 authMiddleware）；明文只在这一次响应里出现，库里只存哈希。
  app.post('/:id/push-token', (c) => {
    const id = Number(c.req.param('id'))
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: t('观测项 id 不合法') }, 400)
    }
    const ct = c.req.header('content-type')
    if (ct && !isJsonContentType(ct)) {
      return c.json({ error: t('写操作必须用 application/json') }, 415)
    }
    const monitor = store.getMonitorById(id)
    if (!monitor || monitor.type !== 'push') {
      return c.json({ error: t('Push 观测项不存在') }, 404)
    }
    const token = store.rotatePushToken(id)
    if (!token) return c.json({ error: t('Push 观测项不存在') }, 404)
    return c.json({ ok: true, monitorId: id, token })
  })

  /* ---------------- POST /:id/check & /:id/beat: 立即观测 ---------------- */
  const checkHandler = async (c: any) => {
    const id = Number(c.req.param('id'))
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: t('观测项 id 不合法') }, 400)
    }
    const ct = c.req.header('content-type')
    if (ct && !isJsonContentType(ct)) {
      return c.json({ error: t('写操作必须用 application/json') }, 415)
    }

    const monitor = store.getMonitorById(id)
    if (!monitor) {
      return c.json({ error: t('观测项不存在') }, 404)
    }

    if (!monitor.active) {
      return c.json({ error: t('这个观测项已暂停，先恢复再立即观测') }, 400)
    }

    const recipe = resolveAction({ id, name: monitor.name, type: monitor.type })
    if (recipe.disabledReason) {
      return c.json({ error: recipe.disabledReason }, 400)
    }

    const run = await runRecipe(id, recipe, engine)
    refreshMonitorSnapshot(store)

    const last = store.getLatestHeartbeat(id)
    return c.json({
      ok: run.ok,
      steps: run.steps,
      latest: last ? mapBeat(last) : null,
    })
  }

  app.post('/:id/check', checkHandler)
  app.post('/:id/beat', checkHandler)

  return app
}

export function createPushRoute(options: PushRouteOptions): Hono {
  const { store, engine } = options
  const now = options.now ?? (() => Date.now())
  const minIntervalMs = options.minIntervalMs ?? PUSH_MIN_INTERVAL_MS
  const app = new Hono()
  // 每项最近一次成功接收的时间，用来限制上报频率（进程内；多实例部署还需在代理侧限流）
  const lastAccepted = new Map<number, number>()

  const pushHandler = async (c: any) => {
    const token = String(c.req.param('token') || '').trim()
    if (!isPushTokenWellFormed(token)) {
      return c.json({ ok: false, msg: 'Monitor not found' }, 404)
    }

    // 只认当前有效的独立 Push 令牌（数字编号兼容已关闭），日志与响应永不回显令牌
    const monitor = store.getMonitorByPushToken(token)
    if (!monitor || monitor.type !== 'push') {
      return c.json({ ok: false, msg: 'Monitor not found' }, 404)
    }
    if (!monitor.active) {
      return c.json({ ok: false, msg: 'Monitor is paused' }, 403)
    }

    const current = now()
    const previous = lastAccepted.get(monitor.id)
    if (previous !== undefined && current - previous < minIntervalMs) {
      return c.json({ ok: false, msg: 'Too many requests' }, 429)
    }

    let msgParam: unknown
    let statusParam: unknown
    let pingParam: unknown
    let rawText: string | undefined

    if (c.req.method === 'POST') {
      const declared = Number(c.req.header('content-length') ?? 0)
      if (Number.isFinite(declared) && declared > PUSH_MAX_BODY_BYTES) {
        return c.json({ ok: false, msg: 'Message too long' }, 413)
      }
      const ct = (c.req.header('content-type') || '').toLowerCase()
      if (ct.includes('application/json')) {
        try {
          const body = await c.req.json()
          if (body && typeof body === 'object') {
            msgParam = body.msg !== undefined ? body.msg : body.message
            statusParam = body.status
            pingParam = body.ping
          }
        } catch {
          return c.json({ ok: false, msg: 'Invalid JSON body' }, 400)
        }
      } else {
        rawText = await c.req.text().catch(() => '')
      }
    }
    if (msgParam === undefined) msgParam = c.req.query('msg')
    if (statusParam === undefined) statusParam = c.req.query('status')
    if (pingParam === undefined) pingParam = c.req.query('ping')

    const parsed = parsePushPayload({ msg: msgParam, status: statusParam, ping: pingParam, rawText })
    if (!parsed.ok) {
      return c.json({ ok: false, msg: parsed.msg }, parsed.httpStatus)
    }

    const prevBeat = store.getLatestHeartbeat(monitor.id)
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
      msg: parsed.msg,
      time: new Date(current).toISOString(),
      duration: parsed.ping ?? 0,
      down_count: downCount,
    }

    const beatId = store.recordHeartbeat(beat)
    // 写入时惰性清理过期条目并限制容量，避免已删除观测项长期占内存
    pruneRateMap(lastAccepted, current, minIntervalMs)
    lastAccepted.set(monitor.id, current)
    engine.notifyBeat(monitor.id, { id: beatId, ...beat })

    return c.json({ ok: true, msg: 'Heartbeat recorded' })
  }

  app.get('/:token', pushHandler)
  app.post('/:token', pushHandler)

  return app
}
