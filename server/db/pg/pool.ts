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

function wrapClient(client: PgPoolClient): PgClientHandle {
  return {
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
    release(err?: Error | boolean): void {
      client.release(err)
    },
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
  pool.on('error', onError)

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
      const handle = wrapClient(rawClient)
      let releaseErr: Error | undefined
      try {
        return await fn(handle)
      } catch (err) {
        if (err instanceof Error) releaseErr = err
        throw err
      } finally {
        handle.release(releaseErr ? false : undefined)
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
