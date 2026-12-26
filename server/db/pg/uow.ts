import { AsyncLocalStorage } from 'node:async_hooks'
import type {
  QueryExecutor,
  QueryResult,
  TransactionIsolationLevel,
  TransactionOptions,
  UnitOfWork,
} from '../../shared/domain/unit-of-work.js'
import type { PgClientHandle, PgPoolHandle } from './pool.js'

interface ActiveTxContext {
  readonly client: PgClientHandle
  readonly depth: number
  nextSavepointId: number
  activeChildSavepoint: boolean
}

const ISOLATION_SQL: Record<TransactionIsolationLevel, string> = {
  'read committed': 'READ COMMITTED',
  'repeatable read': 'REPEATABLE READ',
  serializable: 'SERIALIZABLE',
}

/** 顶层事务瞬态并发冲突重试上限，防止误传 Infinity 或过大值导致重试风暴。 */
export const MAX_PG_TX_RETRIES = 10

/** PG 瞬态并发冲突错误码：40001 serialization_failure、40P01 deadlock_detected */
const RETRYABLE_PG_CODES = new Set(['40001', '40P01'])

export function isRetryablePgError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const code = (err as { code?: unknown }).code
  return typeof code === 'string' && RETRYABLE_PG_CODES.has(code)
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err))
}

function clampRetries(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return 0
  return Math.min(MAX_PG_TX_RETRIES, Math.max(0, Math.trunc(raw)))
}

function createAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason
  if (signal.reason !== undefined) return new Error(String(signal.reason))
  const err = new Error('Transaction aborted')
  err.name = 'AbortError'
  return err
}

function sleepWithJitter(attempt: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortError(signal))
  const baseMs = Math.min(200, 10 * 2 ** attempt)
  const delayMs = Math.max(1, Math.round(baseMs * (0.5 + Math.random() * 0.5)))
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, delayMs)
    const onAbort = () => {
      clearTimeout(timer)
      reject(createAbortError(signal!))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 基于 AsyncLocalStorage 与 PostgreSQL 连接池的工作单元实现。
 * - 顶层事务：BEGIN [ISOLATION LEVEL ...] / COMMIT / ROLLBACK + 异常/COMMIT失败/ROLLBACK失败必然销毁连接；
 * - 嵌套事务：自动降级为 SAVEPOINT sp_N / RELEASE SAVEPOINT / ROLLBACK TO SAVEPOINT，
 *   禁止同一上下文并发开启多个子保存点（避免 Promise.all 交错破坏 LIFO 语义）；
 * - 瞬态并发冲突（40001 / 40P01）：仅在顶层事务按 maxRetries（默认 0，上限 10）做带抖动指数退避重试，
 *   支持 AbortSignal 取消。
 */
export class PgUnitOfWork implements UnitOfWork, QueryExecutor {
  private readonly storage = new AsyncLocalStorage<ActiveTxContext>()

  constructor(private readonly pool: Pick<PgPoolHandle, 'query' | 'withClient'>) {}

  isInTransaction(): boolean {
    return this.storage.getStore() !== undefined
  }

  /** 在独立连接上执行回调（供会话级咨询锁等必须在同一连接上 acquire/release 的原语使用）。 */
  withClient<T>(fn: (client: PgClientHandle) => Promise<T>): Promise<T> {
    return this.pool.withClient(fn)
  }

  /** 返回当前作用域的查询执行器（在事务内返回事务连接，否则返回连接池）。 */
  currentExecutor(): QueryExecutor {
    return this.storage.getStore()?.client ?? this.pool
  }

  async query<T = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<QueryResult<T>> {
    return this.currentExecutor().query<T>(sql, params)
  }

  async withTransaction<T>(
    fn: (tx: QueryExecutor) => Promise<T>,
    opts: TransactionOptions = {},
  ): Promise<T> {
    const active = this.storage.getStore()
    if (active) {
      return this.runNestedSavepoint(active, fn)
    }

    const maxRetries = clampRetries(opts.maxRetries)
    const signal = opts.signal
    const beginSql = opts.isolationLevel
      ? `BEGIN ISOLATION LEVEL ${ISOLATION_SQL[opts.isolationLevel]}`
      : 'BEGIN'

    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) throw createAbortError(signal)
      try {
        return await this.pool.withClient(async (client) => {
          await client.query(beginSql)
          const ctx: ActiveTxContext = {
            client,
            depth: 1,
            nextSavepointId: 0,
            activeChildSavepoint: false,
          }
          let committed = false
          try {
            const result = await this.storage.run(ctx, () => fn(client))
            try {
              await client.query('COMMIT')
              committed = true
            } catch (commitErr) {
              client.markBroken?.(toError(commitErr))
              throw commitErr
            }
            return result
          } catch (err) {
            if (!committed) {
              try {
                await client.query('ROLLBACK')
              } catch (rollbackErr) {
                // ROLLBACK 失败说明连接状态已不可信，强制标记销毁，绝不归还池
                client.markBroken?.(toError(rollbackErr))
              }
            }
            throw err
          }
        })
      } catch (err) {
        if (attempt < maxRetries && isRetryablePgError(err)) {
          await sleepWithJitter(attempt, signal)
          continue
        }
        throw err
      }
    }
  }

  private async runNestedSavepoint<T>(
    parent: ActiveTxContext,
    fn: (tx: QueryExecutor) => Promise<T>,
  ): Promise<T> {
    if (parent.activeChildSavepoint) {
      throw new Error('Concurrent nested transactions on the same UnitOfWork context are not supported')
    }
    parent.activeChildSavepoint = true
    const spIndex = ++parent.nextSavepointId
    const spName = `sp_${spIndex}`
    const nestedCtx: ActiveTxContext = {
      client: parent.client,
      depth: parent.depth + 1,
      nextSavepointId: parent.nextSavepointId,
      activeChildSavepoint: false,
    }
    try {
      try {
        await parent.client.query(`SAVEPOINT ${spName}`)
      } catch (spCreateErr) {
        parent.client.markBroken?.(toError(spCreateErr))
        throw spCreateErr
      }
      try {
        const result = await this.storage.run(nestedCtx, () => fn(parent.client))
        await parent.client.query(`RELEASE SAVEPOINT ${spName}`)
        return result
      } catch (err) {
        try {
          await parent.client.query(`ROLLBACK TO SAVEPOINT ${spName}`)
          await parent.client.query(`RELEASE SAVEPOINT ${spName}`)
        } catch (spErr) {
          parent.client.markBroken?.(toError(spErr))
        }
        throw err
      }
    } finally {
      parent.nextSavepointId = Math.max(parent.nextSavepointId, nestedCtx.nextSavepointId)
      parent.activeChildSavepoint = false
    }
  }
}
