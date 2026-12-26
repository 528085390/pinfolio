import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PgHostsConfigRepository } from '../../contexts/hosts/infrastructure/pg-hosts-config-repository.js'
import { PgServicesRepository } from '../../contexts/services/infrastructure/pg-services-repository.js'
import { migratePg } from './migrator.js'
import type { PgPoolHandle } from './pool.js'
import { PgUnitOfWork } from './uow.js'
import {
  PG_IDENTITY_TABLES,
  TABLE_COLUMN_TYPES,
  TABLE_META,
  type CanonicalColumnType,
  type SqliteV11Table,
} from './verify-migration.js'

/** 21 张核心业务表的严格外键依赖拓扑迁入顺序 */
export const MIGRATION_TOPOLOGICAL_ORDER: readonly SqliteV11Table[] = [
  'settings',
  'sessions',
  'api_tokens',
  'tags',
  'field_defs',
  'assets',
  'notes',
  'note_tags',
  'asset_tags',
  'attachments',
  'note_attachments',
  'asset_renewals',
  'renewal_reminders',
  'monitors',
  'heartbeats',
  'mail_accounts',
  'mail_local_read',
  'mail_messages',
  'mail_bodies',
  'mail_sync_state',
  'host_metrics',
] as const

const ALL_TRUNCATE_TABLES = [
  'service_deployments',
  'service_revisions',
  'service_servers',
  'services',
  'host_configs',
  ...([...MIGRATION_TOPOLOGICAL_ORDER].reverse()),
] as const

export interface OrphanDiagnostics {
  mail_bodies: number
  mail_sync_state: number
  mail_local_read: number
  note_attachments: number
  note_tags: number
  asset_tags: number
  heartbeats: number
  renewal_reminders: number
  totalSkipped: number
}

export interface MigrateSqliteToPgOptions {
  sqlitePath: string
  dataDir: string
  pool: PgPoolHandle
  secretKey?: Buffer
  dryRun?: boolean
  truncateTarget?: boolean
  batchSize?: number
  log?: (msg: string) => void
}

export interface MigrateSqliteToPgResult {
  dryRun: boolean
  userVersion: number
  warnings: string[]
  orphans: OrphanDiagnostics
  tableCounts: Record<string, number>
  sequencesCalibrated: string[]
  servicesImported: boolean
  metricsImported: boolean
}

function toPgValue(
  table: SqliteV11Table,
  col: string,
  raw: unknown,
  type: CanonicalColumnType,
): unknown {
  if (raw === null || raw === undefined) {
    if (table === 'mail_sync_state' && col === 'uid_validity') return '0'
    return null
  }
  switch (type) {
    case 'boolean':
      return raw === true || raw === 1 || raw === '1' || raw === 'true'
    case 'json': {
      if (typeof raw === 'string') {
        const parsed = JSON.parse(raw)
        return JSON.stringify(parsed)
      }
      return JSON.stringify(raw)
    }
    case 'timestamptz': {
      const d = raw instanceof Date ? raw : new Date(String(raw))
      if (Number.isNaN(d.getTime())) {
        throw new Error(`表 ${table}.${col} 包含非法时间戳值: ${String(raw)}`)
      }
      return d.toISOString()
    }
    case 'bigint': {
      if (typeof raw === 'string') {
        const trimmed = raw.trim()
        if (trimmed === '') return '0'
        return BigInt(trimmed).toString()
      }
      if (typeof raw === 'bigint') return raw.toString()
      return BigInt(Math.trunc(Number(raw))).toString()
    }
    case 'int':
      return Math.trunc(Number(raw))
    case 'float': {
      const n = Number(raw)
      return Object.is(n, -0) ? 0 : n
    }
    case 'text':
      return String(raw)
  }
}

function scanOrphans(db: DatabaseSync): OrphanDiagnostics {
  const count = (sql: string) => Number((db.prepare(sql).get() as { n?: number } | undefined)?.n ?? 0)
  const mail_bodies = count(
    'SELECT COUNT(*) AS n FROM mail_bodies WHERE account_id NOT IN (SELECT id FROM mail_accounts)',
  )
  const mail_sync_state = count(
    'SELECT COUNT(*) AS n FROM mail_sync_state WHERE account_id NOT IN (SELECT id FROM mail_accounts)',
  )
  const mail_local_read = count(
    'SELECT COUNT(*) AS n FROM mail_local_read WHERE account_id NOT IN (SELECT id FROM mail_accounts)',
  )
  const note_attachments = count(
    `SELECT COUNT(*) AS n FROM note_attachments na
     WHERE NOT EXISTS (SELECT 1 FROM notes n WHERE n.id = na.note_id)
        OR NOT EXISTS (SELECT 1 FROM attachments a WHERE a.id = na.attachment_id)`,
  )
  const note_tags = count(
    `SELECT COUNT(*) AS n FROM note_tags nt
     WHERE NOT EXISTS (SELECT 1 FROM notes n WHERE n.id = nt.note_id)
        OR NOT EXISTS (SELECT 1 FROM tags t WHERE t.id = nt.tag_id)`,
  )
  const asset_tags = count(
    `SELECT COUNT(*) AS n FROM asset_tags at
     WHERE NOT EXISTS (SELECT 1 FROM assets a WHERE a.id = at.asset_id)
        OR NOT EXISTS (SELECT 1 FROM tags t WHERE t.id = at.tag_id)`,
  )
  const heartbeats = count(
    'SELECT COUNT(*) AS n FROM heartbeats WHERE monitor_id NOT IN (SELECT id FROM monitors)',
  )
  const renewal_reminders = count(
    'SELECT COUNT(*) AS n FROM renewal_reminders WHERE asset_id NOT IN (SELECT id FROM assets)',
  )
  return {
    mail_bodies,
    mail_sync_state,
    mail_local_read,
    note_attachments,
    note_tags,
    asset_tags,
    heartbeats,
    renewal_reminders,
    totalSkipped:
      mail_bodies +
      mail_sync_state +
      mail_local_read +
      note_attachments +
      note_tags +
      asset_tags +
      heartbeats +
      renewal_reminders,
  }
}

function selectValidRowsSql(table: SqliteV11Table): string {
  const orderBy = TABLE_META[table].orderBy
  switch (table) {
    case 'mail_bodies':
    case 'mail_sync_state':
    case 'mail_local_read':
      return `SELECT * FROM ${table} WHERE account_id IN (SELECT id FROM mail_accounts) ORDER BY ${orderBy}`
    case 'note_attachments':
      return `SELECT na.* FROM note_attachments na
              WHERE EXISTS (SELECT 1 FROM notes n WHERE n.id = na.note_id)
                AND EXISTS (SELECT 1 FROM attachments a WHERE a.id = na.attachment_id)
              ORDER BY ${orderBy}`
    case 'note_tags':
      return `SELECT nt.* FROM note_tags nt
              WHERE EXISTS (SELECT 1 FROM notes n WHERE n.id = nt.note_id)
                AND EXISTS (SELECT 1 FROM tags t WHERE t.id = nt.tag_id)
              ORDER BY ${orderBy}`
    case 'asset_tags':
      return `SELECT at.* FROM asset_tags at
              WHERE EXISTS (SELECT 1 FROM assets a WHERE a.id = at.asset_id)
                AND EXISTS (SELECT 1 FROM tags t WHERE t.id = at.tag_id)
              ORDER BY ${orderBy}`
    case 'heartbeats':
      return `SELECT * FROM heartbeats WHERE monitor_id IN (SELECT id FROM monitors) ORDER BY ${orderBy}`
    case 'renewal_reminders':
      return `SELECT * FROM renewal_reminders WHERE asset_id IN (SELECT id FROM assets) ORDER BY ${orderBy}`
    default:
      return `SELECT * FROM ${table} ORDER BY ${orderBy}`
  }
}

/**
 * 离线 SQLite v11（兼容 v10）→ PostgreSQL 17 全量迁库引擎。
 * 严格只读打开源 SQLite，绝不修改源库。
 */
export async function migrateSqliteToPg(
  opts: MigrateSqliteToPgOptions,
): Promise<MigrateSqliteToPgResult> {
  const log = opts.log ?? (() => {})
  const batchSize = Math.max(1, Math.min(opts.batchSize ?? 200, 1000))
  const warnings: string[] = []

  if (!existsSync(opts.sqlitePath)) {
    throw new Error(`源 SQLite 数据库不存在: ${opts.sqlitePath}`)
  }

  const sqlite = new DatabaseSync(opts.sqlitePath, { readOnly: true })
  try {
    const verRow = sqlite.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
    const userVersion = Number(verRow?.user_version ?? 0)
    if (userVersion < 10) {
      throw new Error(`源 SQLite schema user_version=${userVersion} 过旧，至少需要 v10（推荐 v11）`)
    }
    if (userVersion === 10) {
      warnings.push('源 SQLite user_version=10（兼容模式）；建议先升级到 v11 以获得完整字段语义')
    }

    const orphans = scanOrphans(sqlite)
    if (orphans.totalSkipped > 0) {
      warnings.push(`检测到 ${orphans.totalSkipped} 条外键孤儿行，迁入时将安全跳过`)
    }

    const tableCounts: Record<string, number> = {}
    for (const table of MIGRATION_TOPOLOGICAL_ORDER) {
      const rows = sqlite.prepare(selectValidRowsSql(table)).all() as Array<Record<string, unknown>>
      tableCounts[table] = rows.length
    }

    if (opts.dryRun) {
      log(`[dry-run] user_version=${userVersion}, tables=${MIGRATION_TOPOLOGICAL_ORDER.length}, orphans=${orphans.totalSkipped}`)
      return {
        dryRun: true,
        userVersion,
        warnings,
        orphans,
        tableCounts,
        sequencesCalibrated: [],
        servicesImported: existsSync(join(opts.dataDir, 'services.json')),
        metricsImported: existsSync(join(opts.dataDir, 'metrics.json')),
      }
    }

    const { pool } = opts
    await migratePg(pool)
    const uow = new PgUnitOfWork(pool)

    if (opts.truncateTarget) {
      log('[migrate] 按级联清空目标 PG 业务表...')
      await pool.query(`TRUNCATE TABLE ${ALL_TRUNCATE_TABLES.join(', ')} CASCADE`)
    } else {
      for (const table of MIGRATION_TOPOLOGICAL_ORDER) {
        const res = await pool.query<{ n: string | number }>(`SELECT COUNT(*) AS n FROM ${table}`)
        const count = Number(res.rows[0]?.n ?? 0)
        if (count > 0) {
          throw new Error(
            `目标 PG 表 ${table} 非空（${count} 行）。请使用空库，或显式传入 truncateTarget=true 清空后迁入`,
          )
        }
      }
    }

    // 批量拓扑迁入 21 张核心业务表
    for (const table of MIGRATION_TOPOLOGICAL_ORDER) {
      const colTypes = TABLE_COLUMN_TYPES[table]
      const baseCols = Object.keys(colTypes)
      const insertCols = table === 'attachments' ? [...baseCols, 'state'] : baseCols
      const rows = sqlite.prepare(selectValidRowsSql(table)).all() as Array<Record<string, unknown>>

      for (let offset = 0; offset < rows.length; offset += batchSize) {
        const slice = rows.slice(offset, offset + batchSize)
        const placeholders: string[] = []
        const params: unknown[] = []
        let pIdx = 1

        for (const row of slice) {
          const rowPlaceholders: string[] = []
          for (const col of baseCols) {
            rowPlaceholders.push(`$${pIdx++}`)
            params.push(toPgValue(table, col, row[col], colTypes[col]))
          }
          if (table === 'attachments') {
            rowPlaceholders.push(`$${pIdx++}`)
            params.push('ready')
          }
          placeholders.push(`(${rowPlaceholders.join(', ')})`)
        }

        const sql = `INSERT INTO ${table} (${insertCols.join(', ')}) VALUES ${placeholders.join(', ')}`
        await uow.withTransaction(async (tx) => {
          await tx.query(sql, params)
        })
      }
      log(`[migrate] ${table}: ${rows.length} 行`)
    }

    // 决策 A：services.json 关系化入库
    let servicesImported = false
    const servicesPath = join(opts.dataDir, 'services.json')
    if (existsSync(servicesPath)) {
      const rawServices = readFileSync(servicesPath, 'utf8')
      const servicesRepo = new PgServicesRepository(uow, uow)
      await servicesRepo.importLedgerJson(rawServices, {
        source: 'import',
        note: 'sqlite-to-pg-migration',
      })
      servicesImported = true
      log('[migrate] services.json 已关系化入库')
    }

    // 决策 A：metrics.json 关系化入库（host_configs + settings['metrics.base']）
    let metricsImported = false
    const metricsPath = join(opts.dataDir, 'metrics.json')
    if (existsSync(metricsPath)) {
      const rawMetrics = readFileSync(metricsPath, 'utf8')
      const hostsConfigRepo = new PgHostsConfigRepository(
        uow,
        uow,
        opts.secretKey ? () => opts.secretKey! : undefined,
      )
      await hostsConfigRepo.importMetricsConfigJson(rawMetrics)
      metricsImported = true
      log('[migrate] metrics.json 已关系化入库')
    }

    // 动态校准全部 11 张 IDENTITY 表序列（兼容自定义 search_path schema 与默认 public）
    const sequencesCalibrated: string[] = []
    for (const tbl of PG_IDENTITY_TABLES) {
      await pool.query(
        `SELECT setval(
           pg_get_serial_sequence(current_schema() || '.' || $1, 'id'),
           GREATEST(COALESCE((SELECT MAX(id) FROM ${tbl}), 0), 1),
           (SELECT COUNT(*) > 0 FROM ${tbl})
         )`,
        [tbl],
      )
      sequencesCalibrated.push(tbl)
    }
    log(`[migrate] 已校准 ${sequencesCalibrated.length} 张 IDENTITY 表序列`)

    return {
      dryRun: false,
      userVersion,
      warnings,
      orphans,
      tableCounts,
      sequencesCalibrated,
      servicesImported,
      metricsImported,
    }
  } finally {
    sqlite.close()
  }
}
