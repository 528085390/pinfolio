import { existsSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { resolve } from 'node:path'
import { Hono } from 'hono'
import { compress } from 'hono/compress'
import { serve } from '@hono/node-server'
import type { ServerType } from '@hono/node-server'
import { DATA_DIR, ROOT, db } from './db.js'
import { createContainer } from './bootstrap/container.js'
import { createPgAppContainer, type PgAppContainer } from './bootstrap/pg-container.js'
import { createPgPool, hasPgConnectionTarget, resolvePgConfig } from './db/pg/index.js'
import { startAttachmentSweep } from './attachments/store.js'
import { startBackupScheduler } from './backup/schedule.js'
import { bootstrapPassword } from './contexts/identity/infrastructure/bootstrap.js'
import { isHttps } from './contexts/identity/interfaces/http/auth-middleware.js'
import { migrateKumaDb } from './contexts/monitoring/infrastructure/kuma-migrate.js'
import { clearDesktopSession, ensureDesktopSession } from './desktop-session.js'
import { pickLocale, withLocale } from './i18n.js'
import { attachmentsRoute } from './routes/attachments.js'
import { metaRoute } from './routes/meta.js'
import { tunnelRoute } from './routes/tunnel.js'
import { loadKey } from './secrets/key.js'
import { migrateSecrets } from './secrets/migrate.js'
import { handleAppError } from './shared/interfaces/http-error.js'
import { cancelSnapshot, scheduleSnapshot, writeSnapshot } from './snapshot.js'
import { shouldScheduleSnapshot } from './snapshot/target.js'
import { mountStatic } from './static.js'
import { isTestMode } from './test-mode.js'
import { startTunnelProbe } from './tunnel.js'

/**
 * 服务组装：通过统一组合根（server/bootstrap/container.ts）装配全部 8 个限界上下文，
 * 并把 Hono 应用（壳 + /api）、后台定时器和 HTTP 监听打包成 startServer()。
 */

export type StartServerOptions = {
  hostname?: string
  port?: number
  desktopAutoLogin?: boolean
}

export type DesktopSession = { id: string; token: string }

export type ServerHandle = {
  url: string
  port: number
  desktopSession?: DesktopSession
  close(): Promise<void>
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost'])

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.trim().toLowerCase())
}

export function resolveListenOptions(
  opts: StartServerOptions = {},
  env: Record<string, string | undefined> = process.env,
): { hostname: string; port: number; desktopAutoLogin: boolean } {
  const hostname = opts.hostname ?? (env.HOST || '127.0.0.1')
  const port = opts.port ?? Number(env.PORT || 7788)
  const desktopAutoLogin = opts.desktopAutoLogin === true
  if (desktopAutoLogin && !isLoopbackHost(hostname)) {
    throw new Error('desktopAutoLogin 只允许回环地址（127.0.0.1 / ::1 / localhost），当前 hostname=' + hostname)
  }
  return { hostname, port, desktopAutoLogin }
}

function urlHost(address: string): string {
  if (address === '0.0.0.0') return '127.0.0.1'
  if (address === '::' || address === '0:0:0:0:0:0:0:0') return '[::1]'
  return address.includes(':') ? '[' + address + ']' : address
}

export const container = createContainer({ db, dataDir: DATA_DIR })
export const monitorStore = container.monitoring.store
export const monitorEngine = container.monitoring.engine

type RouteBundle = {
  identity: { authMiddleware: any; route: Hono }
  metaRoute: Hono
  notes: { route: Hono }
  assets: { renewalsRoute: Hono; assetsRoute: Hono; tagsRoute: Hono; fieldsRoute: Hono }
  monitoring: { monitorsRoute: Hono; pushRoute: Hono; outboundRoute: Hono }
  mail: { route: Hono }
  hosts: { route: Hono }
  services: { route: Hono }
  tunnelRoute?: Hono
  backup: { route: Hono }
  attachmentsRoute: Hono
}

function buildHonoApp(bundle: RouteBundle, opts: { scheduleSnapshots?: boolean } = {}): Hono {
  const app = new Hono()
  const api = new Hono()

  app.use('*', compress())

  app.use('*', async (c, next) => {
    await next()
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('X-Frame-Options', 'DENY')
    c.header('Referrer-Policy', 'no-referrer')
    c.header('Permissions-Policy', 'geolocation=(), microphone=(), camera=()')
    c.header('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'self'")
    if (isHttps(c)) c.header('Strict-Transport-Security', 'max-age=31536000')
  })

  app.use('*', async (c, next) => {
    const locale = pickLocale(c.req.header('accept-language'))
    await withLocale(locale, () => next())
  })

  api.use('*', bundle.identity.authMiddleware)

  if (opts.scheduleSnapshots) {
    api.use('*', async (c, next) => {
      await next()
      if (!isTestMode() && shouldScheduleSnapshot(c.req.method, c.req.path, c.res.status)) scheduleSnapshot()
    })
  }

  api.route('/auth', bundle.identity.route)
  api.route('/', bundle.metaRoute)
  api.route('/notes', bundle.notes.route)
  api.route('/', bundle.assets.renewalsRoute)
  api.route('/assets', bundle.assets.assetsRoute)
  api.route('/tags', bundle.assets.tagsRoute)
  api.route('/fields', bundle.assets.fieldsRoute)
  api.route('/monitors', bundle.monitoring.monitorsRoute)
  api.route('/push', bundle.monitoring.pushRoute)
  api.route('/outbound', bundle.monitoring.outboundRoute)
  api.route('/mail', bundle.mail.route)
  api.route('/hosts', bundle.hosts.route)
  api.route('/services', bundle.services.route)
  if (bundle.tunnelRoute) api.route('/tunnel', bundle.tunnelRoute)
  api.route('/backup', bundle.backup.route)
  api.route('/attachments', bundle.attachmentsRoute)
  app.route('/api', api)

  mountStatic(app)

  app.notFound((c) => {
    if (c.req.path.startsWith('/api')) return c.json({ error: 'not found' }, 404)
    return c.text('not found', 404)
  })

  app.onError((err, c) => handleAppError(err, c))

  return app
}

export function createApp(): Hono {
  return buildHonoApp(
    {
      identity: container.identity,
      metaRoute,
      notes: container.notes,
      assets: container.assets,
      monitoring: container.monitoring,
      mail: container.mail,
      hosts: container.hosts,
      services: container.services,
      tunnelRoute,
      backup: container.backup,
      attachmentsRoute,
    },
    { scheduleSnapshots: true },
  )
}

/** 复用同一套 Hono 安全中间件与路由装配逻辑创建 PG17 应用实例。 */
export function createPgHonoApp(pgContainer: PgAppContainer): Hono {
  return buildHonoApp(
    {
      identity: pgContainer.identity,
      metaRoute: pgContainer.metaRoute,
      notes: pgContainer.notes,
      assets: pgContainer.assets,
      monitoring: pgContainer.monitoring,
      mail: pgContainer.mail,
      hosts: pgContainer.hosts,
      services: pgContainer.services,
      tunnelRoute,
      backup: pgContainer.backup,
      attachmentsRoute: pgContainer.attachmentsRoute,
    },
    { scheduleSnapshots: false },
  )
}

export async function startPgServer(opts: StartServerOptions = {}): Promise<ServerHandle> {
  const { hostname, port } = resolveListenOptions(opts)
  const pgConfig = resolvePgConfig(process.env)
  const pool = createPgPool(pgConfig)
  const secretKey = loadKey(DATA_DIR)
  const testMode = isTestMode()

  const pgContainer = await createPgAppContainer({
    pool,
    dataDir: DATA_DIR,
    secretKey,
    testMode,
    runMigrations: true,
    ownsPool: true,
  })
  const app = createPgHonoApp(pgContainer)

  const stops: Array<() => void> = []
  const server: ServerType = serve({ fetch: app.fetch, port, hostname }, () => {
    if (testMode) return
    void Promise.resolve(pgContainer.monitoring.engine.start()).catch((err) => {
      console.error('[monitor] start failed:', err)
    })
    try {
      pgContainer.scheduler.start()
    } catch (err) {
      console.error('[scheduler] start failed:', err)
    }
    stops.push(pgContainer.hosts.startPoller())
  })

  if ('requestTimeout' in server) server.requestTimeout = 0
  if ('headersTimeout' in server) server.headersTimeout = 60_000
  if ('timeout' in server) server.timeout = 120_000

  const actualPort = await new Promise<number>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening)
      reject(err)
    }
    const onListening = () => {
      server.off('error', onError)
      const addr = server.address() as AddressInfo | string | null
      resolve(typeof addr === 'object' && addr ? addr.port : port)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    if (server.listening) onListening()
  })

  const addr = server.address() as AddressInfo | string | null
  const listenHost = typeof addr === 'object' && addr ? addr.address : hostname
  const url = 'http://' + urlHost(listenHost) + ':' + actualPort

  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    for (const stop of stops.splice(0)) {
      try { stop() } catch { /* ignore */ }
    }
    await pgContainer.close()
    await new Promise<void>((resolve, reject) => {
      server.close((err?: Error) => (err ? reject(err) : resolve()))
    })
  }

  return { url, port: actualPort, close }
}

export async function startServer(opts: StartServerOptions = {}): Promise<ServerHandle> {
  if (hasPgConnectionTarget(resolvePgConfig(process.env))) {
    return startPgServer(opts)
  }
  const { hostname, port, desktopAutoLogin } = resolveListenOptions(opts)
  const app = createApp()

  bootstrapPassword(db)

  const secretKey = loadKey(DATA_DIR)
  monitorStore.setSecretKey(secretKey)
  const sealed = migrateSecrets(db, secretKey, DATA_DIR)

  const testMode = isTestMode()
  if (!testMode && monitorStore.getAllMonitors().length === 0) {
    const kumaDbCandidate = process.env.KUMA_DB_PATH || (
      existsSync('e:/bqj/kuma/data/kuma.db')
        ? 'e:/bqj/kuma/data/kuma.db'
        : resolve(ROOT, '..', 'kuma', 'data', 'kuma.db')
    )
    if (existsSync(kumaDbCandidate)) {
      try {
        const res = migrateKumaDb(kumaDbCandidate, db)
        if (res.migrated > 0) {
          console.log(`  Kuma 数据已就地迁移  ->  监控项 ${res.migrated} 个 / 心跳 ${res.beats} 条`)
        }
      } catch (err) {
        console.warn('[monitor] Kuma 数据迁移失败：', err)
      }
    }
  }
  if (sealed.mail || sealed.kuma || sealed.metrics || sealed.monitors || sealed.outbound) {
    console.log(
      '  凭据已就地加密  ->  邮箱 ' + sealed.mail + ' 条 / Kuma 口令 ' + sealed.kuma +
        ' / 指标源 ' + sealed.metrics + ' / SSH 监控 ' + sealed.monitors + ' 条 / 出站代理 ' + sealed.outbound + ' 条',
    )
  }

  const stops: Array<() => void> = []
  const server: ServerType = serve({ fetch: app.fetch, port, hostname }, () => {
    if (testMode) {
      stops.push(() => monitorEngine.stop())
      return
    }
    void Promise.resolve(monitorEngine.start()).catch((err) => {
      console.error('[monitor] start failed:', err)
    })
    void writeSnapshot()
    stops.push(
      container.hosts.startPoller(),
      startTunnelProbe(),
      startBackupScheduler(db),
      startAttachmentSweep(),
      container.mail.startSync(),
      () => monitorEngine.stop(),
    )
  })

  if ('requestTimeout' in server) server.requestTimeout = 0
  if ('headersTimeout' in server) server.headersTimeout = 60_000
  if ('timeout' in server) server.timeout = 120_000

  const actualPort = await new Promise<number>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening)
      reject(err)
    }
    const onListening = () => {
      server.off('error', onError)
      const addr = server.address() as AddressInfo | string | null
      resolve(typeof addr === 'object' && addr ? addr.port : port)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    if (server.listening) onListening()
  })

  const addr = server.address() as AddressInfo | string | null
  const listenHost = typeof addr === 'object' && addr ? addr.address : hostname
  const url = 'http://' + urlHost(listenHost) + ':' + actualPort

  let desktopSession: DesktopSession | undefined
  if (desktopAutoLogin) {
    try {
      desktopSession = ensureDesktopSession(db, { ip: '127.0.0.1' })
    } catch (err) {
      cancelSnapshot()
      for (const stop of stops.splice(0)) {
        try { stop() } catch { /* ignore */ }
      }
      await new Promise<void>((resolve) => server.close(() => resolve()))
      throw err
    }
  }

  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    cancelSnapshot()
    try { container.mail.shutdown() } catch { /* ignore */ }
    for (const stop of stops.splice(0)) {
      try { stop() } catch { /* ignore */ }
    }
    if (desktopAutoLogin) {
      try { clearDesktopSession(db) } catch { /* ignore */ }
    }
    await new Promise<void>((resolve, reject) => {
      server.close((err?: Error) => (err ? reject(err) : resolve()))
    })
  }

  return { url, port: actualPort, desktopSession, close }
}
