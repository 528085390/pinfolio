/**
 * 存储无关的查询执行器与工作单元（Unit of Work）抽象。
 * 纯领域/应用契约：严禁导入 pg、node:sqlite 或任何 HTTP/基础设施模块。
 */

export interface QueryResult<T = Record<string, unknown>> {
  readonly rows: readonly T[]
  readonly rowCount: number | null
}

export interface QueryExecutor {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<QueryResult<T>>
}

export type TransactionIsolationLevel =
  | 'read committed'
  | 'repeatable read'
  | 'serializable'

export interface TransactionOptions {
  /** 可选事务隔离级别，默认使用数据库会话默认值（PostgreSQL 为 read committed）。 */
  isolationLevel?: TransactionIsolationLevel
  /**
   * 顶层事务遇到瞬态并发冲突（如 serialization_failure / deadlock_detected）时的最大重试次数。
   * 默认 0（实现端应将其钳制在有界范围，如 0..10），避免包含非幂等外部副作用的事务被意外重放。
   */
  maxRetries?: number
  /** 可选取消信号，用于在事务开始前或重试退避期间中止。 */
  signal?: AbortSignal
}

export interface UnitOfWork {
  /**
   * 在事务边界内执行回调。
   * 若当前异步上下文已处于事务中，应自动复用同一连接并降级为保存点（SAVEPOINT）。
   */
  withTransaction<T>(
    fn: (tx: QueryExecutor) => Promise<T>,
    opts?: TransactionOptions,
  ): Promise<T>
  /** 当前异步执行上下文是否处于事务内。 */
  isInTransaction(): boolean
}
