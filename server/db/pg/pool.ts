import pg from 'pg'
import type { Pool as PgPool, PoolClient as PgPoolClient, PoolConfig } from 'pg'
import type { QueryExecutor, QueryResult } from '../../shared/domain/unit-of-work.js'
import { logger as defaultLogger, summarizeSql, type Logger } from '../../shared/infrastructure/logger.js'
import { type PgConfig, redactDatabaseUrl } from './config.js'

const { Pool } = pg

export interface PgClientHandle extends QueryExecutor {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<QueryResult<T>>
  /** 标记当前连接已破损或持有未知会话状态（如锁未释放），归还池时强制销毁。 */
  markBroken?(err: Error): void
  release(err?: Error | boolean): void
}

export interface PgPoolStats {
  readonly totalCount: number
  readonly idleCount: number
  readonly waitingCount: number
}

export interface PgPoolHandle extends QueryExecutor {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<QueryResult<T>>
  withClient<T>(fn: (client: PgClientHandle) => Promise<T>): Promise<T>
  ping(): Promise<boolean>
  stats(): PgPoolStats
  close(): Promise<void>
}

export const DEFAULT_SLOW_QUERY_MS = 300
export const DEFAULT_SLOW_CONNECT_MS = 1000

export interface CreatePgPoolOptions {
  /** 空闲连接异常回调；未提供时写入脱敏后的 stderr 警告，绝不触发未捕获异常崩进程。 */
  onError?: (err: Error) => void
  /** 可选结构化日志器，用于记录慢 SQL 与连接池等待告警。 */
  logger?: Logger
  /** 慢 SQL 阈值（ms），默认 300，传 0 关闭。 */
  slowQueryMs?: number
  /** 连接池获取连接慢/等待告警阈值（ms），默认 1000，传 0 关闭。 */
  slowConnectMs?: number
}

function toPoolConfig(config: PgConfig): PoolConfig {
  const poolConfig: PoolConfig = {
    max: config.max,
    connectionTimeoutMillis: config.connectionTimeoutMillis,
    idleTimeoutMillis: config.idleTimeoutMillis,
    statement_timeout: config.statementTimeoutMillis > 0 ? config.statementTimeoutMillis : undefined,
    application_name: config.applicationName,
  }
  if (config.connectionString) poolConfig.connectionString = config.connectionString
  if (config.host) poolConfig.host = config.host
  if (config.port !== undefined) poolConfig.port = config.port
  if (config.database) poolConfig.database = config.database
  if (config.user) poolConfig.user = config.user
  if (config.password !== undefined) poolConfig.password = config.password
  if (config.ssl !== undefined) poolConfig.ssl = config.ssl
  if (config.options) poolConfig.options = config.options
  return poolConfig
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err))
}

function wrapClient(
  client: PgPoolClient,
  log: Logger,
  slowQueryMs: number,
): {
  handle: PgClientHandle
  getBrokenError: () => Error | undefined
  isReleased: () => boolean
} {
  let brokenErr: Error | undefined
  let released = false

  const handle: PgClientHandle = {
    async query<T = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ): Promise<QueryResult<T>> {
      const started = Date.now()
      try {
        const res = await client.query(sql, params ? [...params] : undefined)
        const durationMs = Date.now() - started
        if (slowQueryMs > 0 && durationMs > slowQueryMs) {
          log.warn('pg.slow_query', {
            sql: summarizeSql(sql),
            durationMs,
            rowCount: res.rowCount ?? null,
          })
        }
        return {
          rows: res.rows as T[],
          rowCount: res.rowCount ?? null,
        }
      } catch (err) {
        const durationMs = Date.now() - started
        if (slowQueryMs > 0 && durationMs > slowQueryMs) {
          log.warn('pg.slow_query', {
            sql: summarizeSql(sql),
            durationMs,
            result: 'error',
          })
        }
        throw err
      }
    },
    markBroken(err: Error): void {
      if (!brokenErr) brokenErr = err
    },
    release(err?: Error | boolean): void {
      if (released) return
      released = true
      client.release(err ?? brokenErr)
    },
  }

  return {
    handle,
    getBrokenError: () => brokenErr,
    isReleased: () => released,
  }
}

/**
 * 显式创建 PostgreSQL 连接池句柄。
 * 模块导入零副作用，仅在调用本函数时实例化 pg.Pool。
 */
export function createPgPool(
  config: PgConfig,
  opts: CreatePgPoolOptions = {},
): PgPoolHandle {
  const pool: PgPool = new Pool(toPoolConfig(config))
  let closePromise: Promise<void> | null = null
  const log = (opts.logger ?? defaultLogger).child('pg-pool')
  const slowQueryMs = opts.slowQueryMs ?? Number(process.env.PINFOLIO_SLOW_QUERY_MS ?? DEFAULT_SLOW_QUERY_MS)
  const slowConnectMs = opts.slowConnectMs ?? Number(process.env.PINFOLIO_SLOW_CONNECT_MS ?? DEFAULT_SLOW_CONNECT_MS)

  const onError = opts.onError ?? ((err: Error) => {
    const safeMsg = config.connectionString
      ? err.message.replaceAll(config.connectionString, redactDatabaseUrl(config.connectionString))
      : err.message
    const code = (err as { code?: unknown }).code
    log.error('pg.idle_client_error', {
      code: code ? String(code) : undefined,
      error: safeMsg,
    })
  })
  pool.on('error', (err: Error) => {
    try {
      onError(err)
    } catch {
      // 隔离 error 监听器自身抛错，避免演变为未捕获异常崩进程
    }
  })

  return {
    async query<T = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ): Promise<QueryResult<T>> {
      const started = Date.now()
      try {
        const res = await pool.query(sql, params ? [...params] : undefined)
        const durationMs = Date.now() - started
        if (slowQueryMs > 0 && durationMs > slowQueryMs) {
          log.warn('pg.slow_query', {
            sql: summarizeSql(sql),
            durationMs,
            rowCount: res.rowCount ?? null,
          })
        }
        return {
          rows: res.rows as T[],
          rowCount: res.rowCount ?? null,
        }
      } catch (err) {
        const durationMs = Date.now() - started
        if (slowQueryMs > 0 && durationMs > slowQueryMs) {
          log.warn('pg.slow_query', {
            sql: summarizeSql(sql),
            durationMs,
            result: 'error',
          })
        }
        throw err
      }
    },

    async withClient<T>(fn: (client: PgClientHandle) => Promise<T>): Promise<T> {
      const connectStarted = Date.now()
      let rawClient: PgPoolClient
      try {
        rawClient = await pool.connect()
      } catch (err) {
        const waitMs = Date.now() - connectStarted
        if (slowConnectMs > 0 && waitMs > slowConnectMs) {
          log.warn('pg.pool_wait_timeout', {
            durationMs: waitMs,
            waitingCount: pool.waitingCount,
            totalCount: pool.totalCount,
            result: 'error',
          })
        }
        throw err
      }
      const waitMs = Date.now() - connectStarted
      if (slowConnectMs > 0 && waitMs > slowConnectMs) {
        log.warn('pg.pool_wait_slow', {
          durationMs: waitMs,
          waitingCount: pool.waitingCount,
          totalCount: pool.totalCount,
        })
      }
      const { handle, getBrokenError, isReleased } = wrapClient(rawClient, log, slowQueryMs)
      let thrownErr: Error | undefined
      try {
        return await fn(handle)
      } catch (err) {
        thrownErr = toError(err)
        throw err
      } finally {
        if (!isReleased()) {
          // 优先使用显式 markBroken 的错误，其次使用回调抛出的异常，触发 pg-pool 销毁异常连接
          handle.release(getBrokenError() ?? thrownErr)
        }
      }
    },

    async ping(): Promise<boolean> {
      const res = await pool.query('SELECT 1 AS ok')
      return res.rows.length === 1
    },

    stats(): PgPoolStats {
      return {
        totalCount: pool.totalCount,
        idleCount: pool.idleCount,
        waitingCount: pool.waitingCount,
      }
    },

    close(): Promise<void> {
      if (!closePromise) {
        closePromise = pool.end()
      }
      return closePromise
    },
  }
}
