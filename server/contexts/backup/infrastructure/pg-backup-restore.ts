import { t } from '../../../i18n.js'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { migratePg } from '../../../db/pg/migrator.js'
import type { PgPoolHandle } from '../../../db/pg/pool.js'
import { PG_IDENTITY_TABLES } from '../../../db/pg/verify-migration.js'
import { parseManifest, safeMember, type Manifest, type ManifestExternal } from '../domain/core.js'
import {
  PG_BACKUP_TABLES,
  PG_SNAPSHOT_FORMAT,
  PG_SNAPSHOT_MEMBER,
  type PgSnapshotPayload,
} from './pg-backup-collect.js'
import { readTar } from './tar.js'

export interface RestorePgBackupOptions {
  /** 待恢复的 tar.gz 备份包路径 */
  file: string
  /** 目标 PostgreSQL 17 连接池（建议指向独立空库/空 Schema） */
  pool: PgPoolHandle
  /** 可选：将本地附件与 JSON 配置解包到此独立目录 */
  targetDir?: string
  /** 保护：禁止误解包到当前活跃数据目录 */
  currentDataDir?: string
  /** 恢复前是否清空目标业务表（默认 true） */
  truncateTarget?: boolean
  /** 恢复前是否先执行 migratePg（默认 true） */
  runMigrations?: boolean
  /** 批量插入大小（默认 200） */
  batchSize?: number
}

export interface RestorePgBackupReport {
  ok: boolean
  createdAt: string | null
  instanceId: string | null
  tableCounts: Record<string, number>
  sequencesCalibrated: string[]
  restoredFiles: string[]
  external: ManifestExternal | null
  warnings: string[]
  errors: string[]
}

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex')

function norm(p: string): string {
  const abs = resolve(p)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

function insideDir(base: string, candidate: string): boolean {
  const b = norm(base)
  const c = norm(candidate)
  return c !== b && c.startsWith(b + sep)
}

function serializePgParam(value: unknown): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === 'object' && !(value instanceof Date) && !Buffer.isBuffer(value)) {
    return JSON.stringify(value)
  }
  return value
}

/**
 * 独立 PG17 备份恢复验证器：
 * 1. 严格校验 manifest.json 与全部成员 SHA-256（任何不符立即中止，绝不触碰目标库）；
 * 2. 在单事务内按拓扑顺序恢复全部 29 张业务表并校准全部 12 张 IDENTITY 序列；
 * 3. 可选将本地 uploads/ 与兼容配置文件解包到独立目录。
 */
export async function restorePgBackup(
  opts: RestorePgBackupOptions,
): Promise<RestorePgBackupReport> {
  const truncateTarget = opts.truncateTarget ?? true
  const runMigrations = opts.runMigrations ?? true
  const batchSize = Math.max(1, Math.min(opts.batchSize ?? 200, 1000))

  if (opts.targetDir && opts.currentDataDir && norm(opts.targetDir) === norm(opts.currentDataDir)) {
    throw new Error(t('拒绝恢复到当前活跃数据目录 {target}；请指定独立的空目录', { target: opts.targetDir }))
  }

  const report: RestorePgBackupReport = {
    ok: false,
    createdAt: null,
    instanceId: null,
    tableCounts: {},
    sequencesCalibrated: [],
    restoredFiles: [],
    external: null,
    warnings: [],
    errors: [],
  }

  if (!existsSync(opts.file)) {
    report.errors.push(t('备份包不存在：{file}', { file: opts.file }))
    return report
  }

  // 若存在边车 .manifest.json，仅作信息参考，仍以包内 manifest.json 为准
  let entries
  try {
    entries = readTar(gunzipSync(readFileSync(opts.file)))
  } catch (err) {
    report.errors.push(t('读取备份包失败：{reason}', { reason: err instanceof Error ? err.message : String(err) }))
    return report
  }

  const manifestEntry = entries.find((e) => e.name === 'manifest.json')
  if (!manifestEntry) {
    report.errors.push(t('备份包缺少 manifest.json，已中止恢复'))
    return report
  }

  let manifest: Manifest
  try {
    manifest = parseManifest(manifestEntry.data.toString('utf8'))
    report.createdAt = manifest.createdAt ?? null
    report.instanceId = manifest.instanceId ?? null
    report.external = manifest.external ?? null
  } catch (err) {
    report.errors.push(t('manifest.json 解析失败：{reason}', { reason: err instanceof Error ? err.message : String(err) }))
    return report
  }

  // 逐成员 SHA-256、重名、合法大小与路径安全校验
  const expected = new Map<string, { name: string; size: number; sha256: string }>()
  for (const m of manifest.members) {
    const name = String(m.name)
    if (expected.has(name)) {
      report.errors.push(t('manifest.json 存在重复成员：{name}', { name }))
      continue
    }
    if (!Number.isSafeInteger(m.size) || m.size < 0) {
      report.errors.push(t('manifest.json 成员大小非法：{name} ({size})', { name, size: String(m.size) }))
      continue
    }
    expected.set(name, { name, size: m.size, sha256: String(m.sha256) })
  }
  if (report.errors.length > 0) return report

  const verifiedEntries = new Map<string, Buffer>()
  for (const entry of entries) {
    if (entry.name === 'manifest.json') continue
    if (!safeMember(entry.name)) {
      report.errors.push(t('拒绝非法成员路径：{name}', { name: entry.name }))
      continue
    }
    if (verifiedEntries.has(entry.name)) {
      report.errors.push(t('tar 包存在重复成员：{name}', { name: entry.name }))
      continue
    }
    const meta = expected.get(entry.name)
    if (!meta) {
      report.errors.push(t('拒绝未列入清单的成员：{name}', { name: entry.name }))
      continue
    }
    if (meta.size !== entry.data.length || meta.sha256 !== sha256(entry.data)) {
      report.errors.push(t('成员 SHA-256 或大小校验失败：{name}', { name: entry.name }))
      continue
    }
    verifiedEntries.set(entry.name, entry.data)
  }

  // 反向校验：manifest.members 中列出的每个非 manifest.json 成员必须真实存在于归档中
  for (const name of expected.keys()) {
    if (name === 'manifest.json') continue
    if (!verifiedEntries.has(name)) {
      report.errors.push(t('备份包缺失清单成员：{name}', { name }))
    }
  }
  if (report.errors.length > 0) return report

  const snapshotBuf = verifiedEntries.get(PG_SNAPSHOT_MEMBER)
  if (!snapshotBuf) {
    report.errors.push(t('备份包缺少 {member}，无法执行 PG17 恢复', { member: PG_SNAPSHOT_MEMBER }))
    return report
  }

  let snapshot: PgSnapshotPayload
  try {
    snapshot = JSON.parse(snapshotBuf.toString('utf8')) as PgSnapshotPayload
  } catch (err) {
    report.errors.push(t('{member} JSON 解析失败：{reason}', { member: PG_SNAPSHOT_MEMBER, reason: err instanceof Error ? err.message : String(err) }))
    return report
  }
  if (snapshot.format !== PG_SNAPSHOT_FORMAT || !snapshot.tables || typeof snapshot.tables !== 'object') {
    report.errors.push(t('不支持的 PG 快照格式：{format}', { format: String(snapshot.format) }))
    return report
  }

  // 旧快照没有监视行。已应用 0002 的快照缺表则拒绝清库，避免误丢断报状态。
  if (snapshot.schemaMigrations?.some(m => m.version === '0002_push_watch') &&
      !Array.isArray(snapshot.tables.push_watch)) {
    report.errors.push('PG snapshot is missing push_watch')
    return report
  }

  const hasIncidents = snapshot.schemaMigrations?.some(m => m.version === '0003_incidents')
  if (hasIncidents) {
    for (const table of ['incidents', 'incident_cursor']) {
      if (!Array.isArray(snapshot.tables[table])) report.errors.push('PG snapshot is missing ' + table)
    }
    if (report.errors.length) return report
  }

  if (runMigrations) {
    await migratePg(opts.pool)
  }

  // 单事务原子恢复全部业务表 + 序列校准
  await opts.pool.withClient(async (client) => {
    await client.query('BEGIN')
    try {
      if (truncateTarget) {
        const rev = [...PG_BACKUP_TABLES].reverse().join(', ')
        await client.query(`TRUNCATE TABLE ${rev} CASCADE`)
      }

      for (const tbl of PG_BACKUP_TABLES) {
        const rows = snapshot.tables[tbl] ?? []
        report.tableCounts[tbl] = rows.length
        if (rows.length === 0) continue

        // 按第一行的列集合执行批量插入
        const cols = Object.keys(rows[0]!)
        for (let offset = 0; offset < rows.length; offset += batchSize) {
          const slice = rows.slice(offset, offset + batchSize)
          const placeholders: string[] = []
          const params: unknown[] = []
          let pIdx = 1
          for (const row of slice) {
            const rp: string[] = []
            for (const col of cols) {
              rp.push(`$${pIdx++}`)
              params.push(serializePgParam(row[col]))
            }
            placeholders.push(`(${rp.join(', ')})`)
          }
          await client.query(
            `INSERT INTO ${tbl} (${cols.join(', ')}) VALUES ${placeholders.join(', ')}`,
            params,
          )
        }
      }

      if (!hasIncidents) {
        await client.query(`INSERT INTO incident_cursor(monitor_id, heartbeat_id)
          SELECT monitor_id, MAX(id) FROM heartbeats GROUP BY monitor_id
          ON CONFLICT (monitor_id) DO NOTHING`)
      }

      for (const tbl of PG_IDENTITY_TABLES) {
        await client.query(
          `SELECT setval(
             pg_get_serial_sequence(current_schema() || '.' || $1, 'id'),
             GREATEST(COALESCE((SELECT MAX(id) FROM ${tbl}), 0), 1),
             (SELECT COUNT(*) > 0 FROM ${tbl})
           )`,
          [tbl],
        )
        report.sequencesCalibrated.push(tbl)
      }

      await client.query('COMMIT')
    } catch (err) {
      try {
        await client.query('ROLLBACK')
      } catch (rbErr) {
        client.markBroken?.(rbErr instanceof Error ? rbErr : new Error(String(rbErr)))
      }
      throw err
    }
  })

  // 可选：解包本地附件与配置文件到独立目标目录
  if (opts.targetDir) {
    const target = resolve(opts.targetDir)
    mkdirSync(target, { recursive: true })
    for (const [name, data] of verifiedEntries.entries()) {
      if (name === PG_SNAPSHOT_MEMBER) continue
      const dest = resolve(target, name)
      if (!insideDir(target, dest)) {
        report.errors.push(t('拒绝解包越界路径：{name}', { name }))
        continue
      }
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, data)
      report.restoredFiles.push(name)
    }
  }

  if (report.external?.objects?.length) {
    report.warnings.push(
      t('{n} 个 S3 对象存储附件未随逻辑包恢复，请同步核对外部桶对象', { n: report.external.objects.length }),
    )
  }

  report.ok = report.errors.length === 0
  return report
}
