import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to allocate loopback port')))
        return
      }
      const port = addr.port
      srv.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

export function findLocalPgBinDir(explicitDir?: string): string | null {
  const candidates = [
    explicitDir,
    process.env.PG_BIN_DIR?.trim(),
    'E:\\postgre\\bin',
  ].filter((x): x is string => Boolean(x))
  const exeSuffix = process.platform === 'win32' ? '.exe' : ''
  for (const dir of candidates) {
    if (existsSync(join(dir, `initdb${exeSuffix}`)) && existsSync(join(dir, `pg_ctl${exeSuffix}`))) {
      return dir
    }
  }
  return null
}

/**
 * 在 os.tmpdir() 下创建一次性临时隔离 PostgreSQL 集群（随机目录 + 随机空闲端口），
 * 测试结束无论成败均强制 `pg_ctl stop -m immediate` 并删除临时目录。
 * 严禁触碰 E:\postgre\data 或 5432 端口。
 */
export async function withTempPgCluster<T>(
  fn: (baseConfig: PgConfig) => Promise<T>,
  opts: { binDir?: string } = {},
): Promise<T> {
  const binDir = findLocalPgBinDir(opts.binDir)
  if (!binDir) {
    throw new Error('未找到本地 PostgreSQL 工具。请设置 PG_BIN_DIR 指向包含 initdb、pg_ctl 和 postgres 的 PG17 目录，临时集群无法用 TEST_DATABASE_URL 替代。')
  }
  const exeSuffix = process.platform === 'win32' ? '.exe' : ''
  const initdb = join(binDir, `initdb${exeSuffix}`)
  const pgCtl = join(binDir, `pg_ctl${exeSuffix}`)

  const port = await getFreePort()
  const rootDir = mkdtempSync(join(tmpdir(), 'pinfolio-pg-test-'))
  const dataDir = join(rootDir, 'data')
  const logFile = join(rootDir, 'pg.log')
  let started = false

  try {
    const initRes = spawnSync(
      initdb,
      ['-D', dataDir, '-U', 'postgres', '-A', 'trust', '--encoding=UTF8', '--no-locale'],
      { encoding: 'utf8', windowsHide: true },
    )
    if (initRes.status !== 0) {
      throw new Error(`initdb 失败 (exit=${initRes.status}): ${initRes.stderr || initRes.stdout}`)
    }

    // 只走回环 TCP，Linux 普通用户可能无权在发行版默认目录创建 Unix socket。
    const socketOptions = process.platform === 'win32' ? '' : " -k ''"
    const startRes = spawnSync(
      pgCtl,
      ['-D', dataDir, '-l', logFile, '-o', `-p ${port} -h 127.0.0.1${socketOptions}`, '-w', 'start'],
      // Windows 下必须用 stdio: 'ignore'，否则子进程 postgres.exe 继承管道句柄会导致 spawnSync 永久挂起
      { stdio: 'ignore', windowsHide: true },
    )
    if (startRes.status !== 0) {
      const log = existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().slice(-2000) : startRes.error?.message
      throw new Error(`pg_ctl start 失败 (exit=${startRes.status}): ${log || '无启动日志'}`)
    }
    started = true

    const baseConfig: PgConfig = {
      host: '127.0.0.1',
      port,
      database: 'postgres',
      user: 'postgres',
      max: 8,
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 10000,
      statementTimeoutMillis: 15000,
      applicationName: 'pinfolio-temp-pg-test',
    }
    return await fn(baseConfig)
  } finally {
    if (started) {
      try {
        spawnSync(pgCtl, ['-D', dataDir, '-m', 'immediate', '-w', 'stop'], {
          stdio: 'ignore',
          windowsHide: true,
        })
      } catch {
        // 清理阶段吞掉 stop 异常，继续删除临时目录
      }
    }
    try {
      rmSync(rootDir, { recursive: true, force: true })
    } catch {
      // Windows 下句柄释放可能有微秒延迟，尽力清理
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
        max: Math.min(baseConfig.max, 8),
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
