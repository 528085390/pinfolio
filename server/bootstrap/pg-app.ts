import type { AddressInfo } from 'node:net'
import { Hono } from 'hono'
import { compress } from 'hono/compress'
import { serve, type ServerType } from '@hono/node-server'
import { isHttps } from '../contexts/identity/interfaces/http/auth-middleware.js'
import { searchNoStore } from '../contexts/search/interfaces/http/search-route.js'
import { createPgPool, resolvePgConfig } from '../db/pg/index.js'
import { pickLocale, withLocale } from '../i18n.js'
import { loadKey } from '../secrets/key.js'
import { DATA_DIR } from '../shared/infrastructure/paths.js'
import { handleAppError } from '../shared/interfaces/http-error.js'
import { createHttpLoggerMiddleware } from '../shared/interfaces/http-logger.js'
import { mountStatic } from '../static.js'
import { isTestMode } from '../test-mode.js'
import { createPgAppContainer, type PgAppContainer } from './pg-container.js'

export interface PgStartServerOptions {
  hostname?: string
  port?: number
  dataDir?: string
  secretKey?: Buffer
  testMode?: boolean
  runMigrations?: boolean
}

export interface PgServerHandle {
  url: string
  port: number
  close(): Promise<void>
}

function urlHost(address: string): string {
  if (address === '0.0.0.0') return '127.0.0.1'
  if (address === '::' || address === '0:0:0:0:0:0:0:0') return '[::1]'
  return address.includes(':') ? '[' + address + ']' : address
}

/**
 * 纯 PG17 Hono 应用装配（零 SQLite 依赖，绝不触碰 server/db.ts）。
 */
export function createPgHonoApp(pgContainer: PgAppContainer): Hono {
  const app = new Hono()
  const api = new Hono()

  app.use('*', compress())
  app.use('*', createHttpLoggerMiddleware())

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

  api.use('/search/query', searchNoStore)
  api.route('/', pgContainer.identity.agents)
  api.route('/inbox', pgContainer.identity.inboxRoute)
  api.route('/tasks', pgContainer.identity.queueRoute)
  api.route('/tasks', pgContainer.identity.taskRoute)
  api.route('/relations', pgContainer.identity.relationRoute)
  api.route('/projects', pgContainer.identity.projectRoute)
  api.route('/collab', pgContainer.identity.collabRoute)
  api.route('/automation-rules', pgContainer.identity.automationRoute)
  api.route('/events', pgContainer.identity.eventRoute)
  api.route('/views', pgContainer.viewsRoute)
  api.route('/dashboard', pgContainer.dashboardRoute)
  api.use('*', pgContainer.identity.authMiddleware)

  api.route('/auth', pgContainer.identity.route)
  api.route('/', pgContainer.metaRoute)
  api.route('/search', pgContainer.searchRoute)
  api.route('/notes', pgContainer.notes.route)
  api.route('/', pgContainer.assets.renewalsRoute)
  api.route('/assets', pgContainer.assets.assetsRoute)
  api.route('/tags', pgContainer.assets.tagsRoute)
  api.route('/fields', pgContainer.assets.fieldsRoute)
  api.route('/notifications', pgContainer.monitoring.notificationsRoute)
  api.route('/incidents', pgContainer.monitoring.incidentsRoute)
  api.route('/monitors', pgContainer.monitoring.monitorsRoute)
  api.route('/push', pgContainer.monitoring.pushRoute)
  api.route('/outbound', pgContainer.monitoring.outboundRoute)
  api.route('/mail', pgContainer.mail.route)
  api.route('/hosts', pgContainer.hosts.route)
  api.route('/services', pgContainer.services.route)
  api.route('/tunnel', pgContainer.tunnelRoute)
  api.route('/system', pgContainer.systemRoute)
  api.route('/backup', pgContainer.backup.route)
  api.route('/attachments', pgContainer.attachmentsRoute)
  app.route('/api', api)

  mountStatic(app)

  app.notFound((c) => {
    if (c.req.path.startsWith('/api')) return c.json({ error: 'not found' }, 404)
    return c.text('not found', 404)
  })

  app.onError((err, c) => handleAppError(err, c))

  return app
}

/**
 * 启动纯 PG17 HTTP 服务（绝不创建或打开 pinboard.db）。
 * 优雅停机顺序：
 *   1) 标记 draining=true（/api/ready 立刻返回 503）
 *   2) server.close() 等待在途 HTTP 请求完成
 *   3) 停止 hostsPoller / Scheduler / MonitorEngine / Mail 连接池
 *   4) 关闭 PG 连接池 pool.close()
 */
export async function startPgServer(opts: PgStartServerOptions = {}): Promise<PgServerHandle> {
  const hostname = opts.hostname ?? (process.env.HOST || '127.0.0.1')
  const port = opts.port ?? Number(process.env.PORT || 7788)
  const dataDir = opts.dataDir ?? DATA_DIR
  const testMode = opts.testMode ?? isTestMode()
  const pgConfig = resolvePgConfig(process.env)
  const pool = createPgPool(pgConfig)
  const secretKey = opts.secretKey ?? loadKey(dataDir)

  const pgContainer = await createPgAppContainer({
    pool,
    dataDir,
    secretKey,
    testMode,
    runMigrations: opts.runMigrations ?? true,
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
    // ① 先标记 draining，使 /api/ready 立刻返回 503 停止接入新流量
    pgContainer.beginDrain()
    // ② 等待在途 HTTP 请求完成
    await new Promise<void>((resolve, reject) => {
      server.close((err?: Error) => (err ? reject(err) : resolve()))
    })
    // ③ 停止后台轮询与调度任务
    for (const stop of stops.splice(0)) {
      try { stop() } catch { /* ignore */ }
    }
    await pgContainer.stopBackground()
    // ④ 最后关闭连接池
    await pgContainer.closePool()
  }

  return { url, port: actualPort, close }
}
