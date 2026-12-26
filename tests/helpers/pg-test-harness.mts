import { randomUUID } from 'node:crypto'
import pg from 'pg'
import {
  createPgPool,
  type PgConfig,
  type PgPoolHandle,
  redactDatabaseUrl,
  resolvePgConfig,
} from '../../server/db/pg/index.js'

const SAFE_SCHEMA_RE = /^pinfolio_test_[0-9a-f_]+$/

export interface PgProbeResult {
  readonly available: boolean
  readonly source: 'TEST_DATABASE_URL' | 'local-default' | 'none'
  readonly reason?: string
  readonly baseConfig?: PgConfig
}

async function probeWithClient(clientConfig: pg.ClientConfig): Promise<void> {
  const client = new pg.Client(clientConfig)
  // 防止 SASL/SCRAM 握手失败时底层 socket 长时间未释放导致测试进程挂起
  const destroySocket = () => {
    const raw = client as unknown as { connection?: { stream?: { destroy?: () => void } } }
    raw.connection?.stream?.destroy?.()
  }
  try {
    await client.connect()
    await client.query('SELECT 1 AS ok')
  } catch (err) {
    destroySocket()
    throw err
  } finally {
    try {
      await Promise.race([
        client.end(),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 200)
          t.unref()
        }),
      ])
    } catch {
      destroySocket()
    }
  }
}

/**
 * 探测测试用 PostgreSQL 是否可用（纯只读 SELECT 1，绝不修改本机任何配置或既有数据库）。
 * 优先使用环境变量 TEST_DATABASE_URL；未设置时仅做只读探活尝试。
 */
export async function probeTestPg(): Promise<PgProbeResult> {
  const envUrl = process.env.TEST_DATABASE_URL?.trim()
  if (envUrl) {
    const config = resolvePgConfig({
      ...process.env,
      DATABASE_URL: envUrl,
      PG_POOL_MAX: '5',
      PG_CONNECTION_TIMEOUT_MS: '3000',
    })
    try {
      await probeWithClient({
        connectionString: config.connectionString,
        ssl: config.ssl,
        connectionTimeoutMillis: 3000,
        statement_timeout: 5000,
        application_name: 'pinfolio-test-probe',
      })
      return { available: true, source: 'TEST_DATABASE_URL', baseConfig: config }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        available: false,
        source: 'TEST_DATABASE_URL',
        reason: `无法连接 TEST_DATABASE_URL (${redactDatabaseUrl(envUrl)}): ${msg}`,
      }
    }
  }

  // 安全只读探测默认本机 postgres（无密码/不改配置/不碰既有用户数据）
  const localConfig: PgConfig = {
    host: 'localhost',
    port: 5432,
    database: 'postgres',
    user: 'postgres',
    max: 2,
    connectionTimeoutMillis: 2000,
    idleTimeoutMillis: 5000,
    statementTimeoutMillis: 5000,
    applicationName: 'pinfolio-test-probe',
  }
  try {
    await probeWithClient({
      host: localConfig.host,
      port: localConfig.port,
      database: localConfig.database,
      user: localConfig.user,
      connectionTimeoutMillis: 2000,
      statement_timeout: 5000,
      application_name: 'pinfolio-test-probe',
    })
    return { available: true, source: 'local-default', baseConfig: localConfig }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      available: false,
      source: 'none',
      reason: `未设置 TEST_DATABASE_URL，且本机默认只读探活未通过: ${msg}`,
    }
  }
}

/**
 * 为单个测试套件创建随机隔离 schema（pinfolio_test_<uuid>），
 * 并在 finally 中强制 DROP SCHEMA ... CASCADE 且关闭连接池。
 */
export async function withTestPgSchema<T>(
  baseConfig: PgConfig,
  fn: (pool: PgPoolHandle, schemaName: string) => Promise<T>,
): Promise<T> {
  const schemaName = `pinfolio_test_${randomUUID().replace(/-/g, '_')}`
  if (!SAFE_SCHEMA_RE.test(schemaName)) {
    throw new Error(`Unsafe test schema name: ${schemaName}`)
  }

  const adminPool = createPgPool({ ...baseConfig, max: 2 }, { onError: () => {} })
  let schemaCreated = false
  let scopedPool: PgPoolHandle | undefined
  try {
    await adminPool.query(`CREATE SCHEMA "${schemaName}"`)
    schemaCreated = true

    scopedPool = createPgPool(
      {
        ...baseConfig,
        max: Math.min(baseConfig.max, 5),
        options: `-c search_path=${schemaName},public`,
      },
      { onError: () => {} },
    )

    return await fn(scopedPool, schemaName)
  } finally {
    if (scopedPool) {
      try {
        await scopedPool.close()
      } catch {
        // 确保 scopedPool.close() 异常不阻塞 schema 清理与 adminPool 关闭
      }
    }
    try {
      if (schemaCreated) {
        await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`)
      }
    } finally {
      await adminPool.close()
    }
  }
}
