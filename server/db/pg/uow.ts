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
}

const ISOLATION_SQL: Record<TransactionIsolationLevel, string> = {
  'read committed': 'READ COMMITTED',
  'repeatable read': 'REPEATABLE READ',
  serializable: 'SERIALIZABLE',
}

/** PG 瞬态并发冲突错误码：40001 serialization_failure、40P01 deadlock_detected */
const RETRYABLE_PG_CODES = new Set(['40001', '40P01'])

export function isRetryablePgError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const code = (err as { code?: unknown }).code
  return typeof code === 'string' && RETRYABLE_PG_CODES.has(code)
}

/**
 * 基于 AsyncLocalStorage 与 PostgreSQL 连接池的工作单元实现。
 * - 顶层事务：BEGIN [ISOLATION LEVEL ...] / COMMIT / ROLLBACK + 必然释放连接；
 * - 嵌套事务：自动降级为 SAVEPOINT sp_N / RELEASE SAVEPOINT / ROLLBACK TO SAVEPOINT，
 *   内层失败并被外层捕获时不会污染外层事务；
 * - 瞬态并发冲突（40001 / 40P01）：仅在顶层事务按 maxRetries（默认 0）做有界重试。
 */
export class PgUnitOfWork implements UnitOfWork, QueryExecutor {
  private readonly storage = new AsyncLocalStorage<ActiveTxContext>()

  constructor(private readonly pool: Pick<PgPoolHandle, 'query' | 'withClient'>) {}

  isInTransaction(): boolean {
    return this.storage.getStore() !== undefined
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

    const maxRetries = Math.max(0, Math.trunc(opts.maxRetries ?? 0))
    const beginSql = opts.isolationLevel
      ? `BEGIN ISOLATION LEVEL ${ISOLATION_SQL[opts.isolationLevel]}`
      : 'BEGIN'

    for (let attempt = 0; ; attempt++) {
      try {
        return await this.pool.withClient(async (client) => {
          await client.query(beginSql)
          const ctx: ActiveTxContext = {
            client,
            depth: 1,
            nextSavepointId: 0,
          }
          try {
            const result = await this.storage.run(ctx, () => fn(client))
            await client.query('COMMIT')
            return result
          } catch (err) {
            try {
              await client.query('ROLLBACK')
            } catch {
              // 忽略回滚时的二次错误，保留原始业务/数据库异常
            }
            throw err
          }
        })
      } catch (err) {
        if (attempt < maxRetries && isRetryablePgError(err)) {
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
    const spIndex = ++parent.nextSavepointId
    const spName = `sp_${spIndex}`
    await parent.client.query(`SAVEPOINT ${spName}`)
    const nestedCtx: ActiveTxContext = {
      client: parent.client,
      depth: parent.depth + 1,
      nextSavepointId: parent.nextSavepointId,
    }
    try {
      const result = await this.storage.run(nestedCtx, () => fn(parent.client))
      await parent.client.query(`RELEASE SAVEPOINT ${spName}`)
      return result
    } catch (err) {
      try {
        await parent.client.query(`ROLLBACK TO SAVEPOINT ${spName}`)
        await parent.client.query(`RELEASE SAVEPOINT ${spName}`)
      } catch {
        // 保存点回滚失败时透传原始异常
      }
      throw err
    } finally {
      parent.nextSavepointId = Math.max(parent.nextSavepointId, nestedCtx.nextSavepointId)
    }
  }
}
