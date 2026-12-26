import pg from 'pg'
import type { Pool as PgPool, PoolClient as PgPoolClient, PoolConfig } from 'pg'
import type { QueryExecutor, QueryResult } from '../../shared/domain/unit-of-work.js'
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

export interface CreatePgPoolOptions {
  /** 空闲连接异常回调；未提供时写入脱敏后的 stderr 警告，绝不触发未捕获异常崩进程。 */
  onError?: (err: Error) => void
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

function wrapClient(client: PgPoolClient): {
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
      const res = await client.query(sql, params ? [...params] : undefined)
      return {
        rows: res.rows as T[],
        rowCount: res.rowCount ?? null,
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

  const onError = opts.onError ?? ((err: Error) => {
    const safeMsg = config.connectionString
      ? err.message.replaceAll(config.connectionString, redactDatabaseUrl(config.connectionString))
      : err.message
    const code = (err as { code?: unknown }).code
    console.error('[pg-pool] idle client error', code ? `(${String(code)})` : '', safeMsg)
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
      const res = await pool.query(sql, params ? [...params] : undefined)
      return {
        rows: res.rows as T[],
        rowCount: res.rowCount ?? null,
      }
    },

    async withClient<T>(fn: (client: PgClientHandle) => Promise<T>): Promise<T> {
      const rawClient = await pool.connect()
      const { handle, getBrokenError, isReleased } = wrapClient(rawClient)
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
