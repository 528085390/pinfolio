import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveProjectRoot } from '../../shared/infrastructure/paths.js'
import type { PgClientHandle, PgPoolHandle } from './pool.js'

export const PG_MIGRATION_LOCK_KEY = 'pinfolio_schema_migrations'

const ENSURE_MIGRATIONS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version    TEXT        PRIMARY KEY,
  checksum   TEXT        NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)
`

export interface MigrationFile {
  readonly version: string
  readonly numericPrefix: number
  readonly filePath: string
  readonly sql: string
  readonly checksum: string
}

export interface AppliedMigrationRow {
  readonly version: string
  readonly checksum: string
  readonly applied_at: string | Date
}

export interface MigratePgResult {
  readonly applied: readonly string[]
  readonly skipped: readonly string[]
  readonly totalOnDisk: number
  readonly migrationsDir: string
}

export interface PgSchemaStatus {
  readonly migrationsDir: string
  readonly applied: readonly AppliedMigrationRow[]
  readonly pending: readonly string[]
  readonly drifted: readonly string[]
}

export interface MigratePgOptions {
  /** 显式指定迁移 SQL 目录（主要用于单元测试）。 */
  migrationsDir?: string
}

/** 计算跨平台一致的 SQL SHA-256 摘要（统一 CRLF / CR -> LF）。 */
export function computeSqlChecksum(sql: string): string {
  const normalized = sql.replace(/\r\n?/g, '\n')
  return createHash('sha256').update(normalized, 'utf8').digest('hex')
}

/**
 * 定位 `server/db/pg/migrations` 目录。
 * 同时兼容 tsx 源码运行与 esbuild 打包后运行（dist/server.js）。
 */
export function resolveMigrationsDir(explicitDir?: string): string {
  if (explicitDir) return explicitDir
  const here = dirname(fileURLToPath(import.meta.url))
  const projectRoot = resolveProjectRoot(import.meta.url)
  const candidates = [
    join(here, 'migrations'),
    join(projectRoot, 'server', 'db', 'pg', 'migrations'),
    join(here, '..', 'server', 'db', 'pg', 'migrations'),
  ]
  for (const dir of candidates) {
    if (existsSync(dir)) return dir
  }
  throw new Error(`PostgreSQL migrations directory not found. Tried: ${candidates.join(', ')}`)
}

/**
 * 按数字前缀升序读取磁盘迁移 SQL 文件。
 */
export function loadMigrationFiles(migrationsDir: string): MigrationFile[] {
  const entries = readdirSync(migrationsDir).filter((name) => name.endsWith('.sql'))
  const files: MigrationFile[] = entries.map((name) => {
    const match = /^(\d+)[_-]/.exec(name)
    if (!match) {
      throw new Error(`Invalid migration filename "${name}": expected numeric prefix (e.g. 0001_initial.sql)`)
    }
    const filePath = join(migrationsDir, name)
    const sql = readFileSync(filePath, 'utf8')
    const version = name.replace(/\.sql$/, '')
    return {
      version,
      numericPrefix: Number(match[1]),
      filePath,
      sql,
      checksum: computeSqlChecksum(sql),
    }
  })

  files.sort((a, b) => {
    if (a.numericPrefix !== b.numericPrefix) return a.numericPrefix - b.numericPrefix
    return a.version.localeCompare(b.version)
  })
  return files
}

async function ensureSchemaMigrationsTable(client: PgClientHandle): Promise<void> {
  await client.query(ENSURE_MIGRATIONS_TABLE_SQL)
}

async function readAppliedMigrations(executor: {
  query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<{ rows: readonly T[] }>
}): Promise<AppliedMigrationRow[]> {
  const res = await executor.query<AppliedMigrationRow>(
    'SELECT version, checksum, applied_at FROM schema_migrations ORDER BY version ASC',
  )
  return [...res.rows]
}

/**
 * 执行 PostgreSQL 迁移：
 * 1. 同一连接上获取/释放会话级咨询锁 pg_advisory_lock(hashtext('pinfolio_schema_migrations'))；
 * 2. 自动建 schema_migrations；
 * 3. 校验已应用迁移 checksum，发现漂移立即抛错拒绝启动；
 * 4. 逐个以独立事务应用待执行迁移，重复执行 100% 幂等。
 */
export async function migratePg(
  pool: Pick<PgPoolHandle, 'withClient'>,
  opts: MigratePgOptions = {},
): Promise<MigratePgResult> {
  const migrationsDir = resolveMigrationsDir(opts.migrationsDir)
  const files = loadMigrationFiles(migrationsDir)

  return pool.withClient(async (client) => {
    let lockAcquired = false
    let primaryErr: unknown
    try {
      await client.query('SELECT pg_advisory_lock(hashtext($1))', [PG_MIGRATION_LOCK_KEY])
      lockAcquired = true

      await ensureSchemaMigrationsTable(client)
      const appliedRows = await readAppliedMigrations(client)
      const appliedMap = new Map(appliedRows.map((row) => [row.version, row.checksum]))

      const applied: string[] = []
      const skipped: string[] = []

      for (const file of files) {
        const existingChecksum = appliedMap.get(file.version)
        if (existingChecksum !== undefined) {
          if (existingChecksum !== file.checksum) {
            throw new Error(
              `Migration checksum mismatch for "${file.version}": db=${existingChecksum}, disk=${file.checksum}`,
            )
          }
          skipped.push(file.version)
          continue
        }

        await client.query('BEGIN')
        try {
          await client.query(file.sql)
          await client.query(
            'INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)',
            [file.version, file.checksum],
          )
          await client.query('COMMIT')
          applied.push(file.version)
        } catch (err) {
          try {
            await client.query('ROLLBACK')
          } catch (rollbackErr) {
            client.markBroken?.(rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr)))
          }
          throw err
        }
      }

      return {
        applied,
        skipped,
        totalOnDisk: files.length,
        migrationsDir,
      }
    } catch (err) {
      primaryErr = err
      throw err
    } finally {
      if (lockAcquired) {
        let unlockErr: Error | undefined
        try {
          const res = await client.query<{ unlocked?: boolean }>(
            'SELECT pg_advisory_unlock(hashtext($1)) AS unlocked',
            [PG_MIGRATION_LOCK_KEY],
          )
          if (res.rows[0]?.unlocked !== true) {
            unlockErr = new Error(
              `Failed to release migration advisory lock "${PG_MIGRATION_LOCK_KEY}": unlocked=${String(res.rows[0]?.unlocked)}`,
            )
          }
        } catch (err) {
          unlockErr = err instanceof Error ? err : new Error(String(err))
        }
        if (unlockErr) {
          // 无论是否存在 primaryErr，解锁失败都必须销毁连接，防止持锁连接回池造成死锁
          client.markBroken?.(unlockErr)
          if (primaryErr === undefined) throw unlockErr
        }
      }
    }
  })
}

/**
 * 只读检查当前 PostgreSQL 迁移状态（pending / drifted / applied）。
 * 若 schema_migrations 尚不存在，返回空 applied 列表并将全部磁盘文件标为 pending。
 */
export async function getPgSchemaStatus(
  pool: Pick<PgPoolHandle, 'query'>,
  opts: MigratePgOptions = {},
): Promise<PgSchemaStatus> {
  const migrationsDir = resolveMigrationsDir(opts.migrationsDir)
  const files = loadMigrationFiles(migrationsDir)

  const tableCheck = await pool.query<{ exists: boolean }>(
    `SELECT EXISTS (
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = ANY(current_schemas(false))
        AND table_name = 'schema_migrations'
    ) AS exists`,
  )
  if (!tableCheck.rows[0]?.exists) {
    return {
      migrationsDir,
      applied: [],
      pending: files.map((f) => f.version),
      drifted: [],
    }
  }

  const applied = await readAppliedMigrations(pool)
  const appliedMap = new Map(applied.map((row) => [row.version, row.checksum]))
  const pending: string[] = []
  const drifted: string[] = []

  for (const file of files) {
    const existingChecksum = appliedMap.get(file.version)
    if (existingChecksum === undefined) {
      pending.push(file.version)
    } else if (existingChecksum !== file.checksum) {
      drifted.push(file.version)
    }
  }

  return {
    migrationsDir,
    applied,
    pending,
    drifted,
  }
}
