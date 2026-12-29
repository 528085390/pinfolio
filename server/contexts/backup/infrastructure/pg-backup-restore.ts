import { t } from '../../../i18n.js'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import { migratePg } from '../../../db/pg/migrator.js'
import type { PgPoolHandle } from '../../../db/pg/pool.js'
import { PG_HIGH_WATER_IDENTITY_TABLES, PG_IDENTITY_TABLES } from '../../../db/pg/verify-migration.js'
import { parseManifest, safeMember, type ManifestExternal } from '../domain/core.js'
import {
  PG_BACKUP_TABLES,
  PG_SNAPSHOT_FORMAT,
  PG_SNAPSHOT_MEMBER,
  type PgSnapshotPayload,
} from './pg-backup-collect.js'
import { readFileHeader } from './tar.js'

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

// 清单必须是本项目写入的首个成员。先限制清单，再按声明的成员、填充和尾块限制解压。
const BLOCK = 512
const MAX_MANIFEST = 16 * 1024 ** 2
const MAX_TAR = 1024 ** 3

async function readPgArchive(file: string) {
  const hash = createHash('sha256')
  const input = createReadStream(file)
  input.on('data', chunk => hash.update(chunk))
  const result = await pipeline(input, createGunzip(), async (stream: AsyncIterable<Buffer>) => {
    const iterator = stream[Symbol.asyncIterator]()
    let pending: Buffer = Buffer.alloc(0)
    // 只拼接实际收到的字节，绝不按未验证的 tar 头预分配内存。
    async function take(size: number) {
      const parts: Buffer[] = []
      let left = size
      while (left > 0) {
        if (!pending.length) {
          const next = await iterator.next()
          if (next.done) throw new Error('Truncated tar')
          pending = next.value
        }
        const part = pending.subarray(0, left)
        parts.push(part)
        pending = pending.subarray(part.length)
        left -= part.length
      }
      return Buffer.concat(parts, size)
    }

    const first = readFileHeader(await take(BLOCK))
    if (first?.name !== 'manifest.json') throw new Error(t('备份包缺少 manifest.json，已中止恢复'))
    if (first.size > MAX_MANIFEST) throw new Error('PG manifest too large')
    const rawManifest = (await take(first.padded)).toString('utf8', 0, first.size)
    let manifest
    try {
      manifest = parseManifest(rawManifest)
    } catch (err) {
      throw new Error(t('manifest.json 解析失败：{reason}', { reason: err instanceof Error ? err.message : String(err) }))
    }
    let limit = BLOCK + first.padded + 2 * BLOCK
    const expected = new Map<string, { size: number; sha256: string }>()
    for (const { name, size, sha256 } of manifest.members) {
      if (!Number.isSafeInteger(size) || size < 0) {
        throw new Error(t('manifest.json 成员大小非法：{name} ({size})', { name, size: String(size) }))
      }
      if (name === 'manifest.json' || expected.has(name)) throw new Error(t('manifest.json 存在重复成员：{name}', { name }))
      if (typeof name !== 'string' || !safeMember(name)) throw new Error(t('拒绝非法成员路径：{name}', { name }))
      limit += BLOCK + Math.ceil(size / BLOCK) * BLOCK
      if (limit > MAX_TAR) throw new Error('PG archive too large')
      expected.set(name, { size, sha256 })
    }

    const verifiedEntries = new Map<string, Buffer>()
    for (;;) {
      const header = readFileHeader(await take(BLOCK))
      if (!header) break
      const { name, size, padded } = header
      if (!safeMember(name)) throw new Error(t('拒绝非法成员路径：{name}', { name }))
      if (name === 'manifest.json' || verifiedEntries.has(name)) throw new Error(t('tar 包存在重复成员：{name}', { name }))
      const meta = expected.get(name)
      if (!meta) throw new Error(t('拒绝未列入清单的成员：{name}', { name }))
      if (meta.size !== size) throw new Error(t('成员 SHA-256 或大小校验失败：{name}', { name }))
      expected.delete(name)
      const data = (await take(padded)).subarray(0, size)
      if (sha256(data) !== meta.sha256) throw new Error(t('成员 SHA-256 或大小校验失败：{name}', { name }))
      verifiedEntries.set(name, data)
    }
    if (readFileHeader(await take(BLOCK)) || pending.length || !(await iterator.next()).done) {
      throw new Error('Unexpected trailing tar data')
    }
    const missing = expected.keys().next()
    if (!missing.done) throw new Error(t('备份包缺失清单成员：{name}', { name: missing.value }))
    return { manifest, verifiedEntries }
  })
  return { ...result, archiveSha256: hash.digest('hex') }
}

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
 * 独立 PG17 备份恢复验证器，读取归档前拒绝活跃目录。
 * 1. 严格校验 manifest.json 与全部成员 SHA-256（任何不符立即中止，绝不触碰目标库）；
 * 2. 在单事务内按拓扑顺序恢复全部 54 张业务表并校准全部 32 张 IDENTITY 序列；
 * 3. 可选将本地 uploads/ 与兼容配置文件解包到独立目录。
 */
export async function restorePgBackup(
  opts: RestorePgBackupOptions,
): Promise<RestorePgBackupReport> {
  if (opts.targetDir && opts.currentDataDir && norm(opts.targetDir) === norm(opts.currentDataDir)) {
    throw new Error(t('拒绝恢复到当前活跃数据目录 {target}；请指定独立的空目录', { target: opts.targetDir }))
  }
  const prepared = await readPgBackup(opts)
  return prepared.ok ? restoreVerified(opts, prepared) : prepared.report
}

/** 演练仅能写入空 schema。预检和恢复共用同一份内容，不重新打开源路径。 */
export async function preparePgDrill(file: string) {
  const prepared = await readPgBackup({ file })
  if (!prepared.ok) return prepared
  const { snapshot, manifest, archiveSha256 } = prepared
  return {
    ok: true as const, snapshot, manifest, archiveSha256,
    restore: (pool: PgPoolHandle) => restoreVerified({ pool, truncateTarget: false }, prepared),
  }
}

async function readPgBackup(opts: Pick<RestorePgBackupOptions, 'file'>) {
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

  const failure = { ok: false as const, report }
  if (!existsSync(opts.file)) {
    report.errors.push(t('备份包不存在：{file}', { file: opts.file }))
    return failure
  }

  // 若存在边车 .manifest.json，仅作信息参考，仍以包内 manifest.json 为准
  let archive
  try {
    archive = await readPgArchive(opts.file)
  } catch (err) {
    report.errors.push(t('读取备份包失败：{reason}', { reason: err instanceof Error ? err.message : String(err) }))
    return failure
  }

  const { manifest, verifiedEntries, archiveSha256 } = archive
  report.createdAt = manifest.createdAt ?? null
  report.instanceId = manifest.instanceId ?? null
  report.external = manifest.external ?? null

  const snapshotBuf = verifiedEntries.get(PG_SNAPSHOT_MEMBER)
  if (!snapshotBuf) {
    report.errors.push(t('备份包缺少 {member}，无法执行 PG17 恢复', { member: PG_SNAPSHOT_MEMBER }))
    return failure
  }

  let snapshot: PgSnapshotPayload
  try {
    snapshot = JSON.parse(snapshotBuf.toString('utf8')) as PgSnapshotPayload
  } catch (err) {
    report.errors.push(t('{member} JSON 解析失败：{reason}', { member: PG_SNAPSHOT_MEMBER, reason: err instanceof Error ? err.message : String(err) }))
    return failure
  }
  if (!snapshot) {
    report.errors.push('Empty PG snapshot')
    return failure
  }
  if (snapshot.format !== PG_SNAPSHOT_FORMAT || !snapshot.tables || typeof snapshot.tables !== 'object') {
    report.errors.push(t('不支持的 PG 快照格式：{format}', { format: String(snapshot.format) }))
    return failure
  }

  if (snapshot.schemaMigrations?.some(m => m.version === '0017_note_scope')) {
    if (
      !Array.isArray(snapshot.tables.notes) ||
      snapshot.tables.notes.some(row => row.scope !== 'normal' && row.scope !== 'project_only')
    ) {
      report.errors.push('PG snapshot is missing valid notes.scope')
      return failure
    }
  }

  // 旧快照没有监视行。已应用 0002 的快照缺表则拒绝清库，避免误丢断报状态。
  if (snapshot.schemaMigrations?.some(m => m.version === '0002_push_watch') &&
      !Array.isArray(snapshot.tables.push_watch)) {
    report.errors.push('PG snapshot is missing push_watch')
    return failure
  }

  if (snapshot.schemaMigrations?.some(m => m.version === '0013_automation_rules')) {
    for (const table of ['automation_rules', 'automation_runs', 'automation_actions']) {
      if (!Array.isArray(snapshot.tables[table])) report.errors.push('PG snapshot is missing ' + table)
      if (table === 'automation_actions') continue
      const seq = snapshot.sequences?.[table]
      if (!seq || !/^[1-9]\d{0,18}$/.test(seq.lastValue) || typeof seq.isCalled !== 'boolean')
        report.errors.push('PG snapshot is missing sequence ' + table)
    }
    if (report.errors.length) return failure
  }

  if (snapshot.schemaMigrations?.some(m => m.version === '0011_relations')) {
    for (const table of ['resource_relations','relation_receipts']) {
      if (!Array.isArray(snapshot.tables[table])) report.errors.push('PG snapshot is missing ' + table)
    }
    const seq = snapshot.sequences?.resource_relations
    if (!seq || !/^[1-9]\d{0,18}$/.test(seq.lastValue) || typeof seq.isCalled !== 'boolean')
      report.errors.push('PG snapshot is missing sequence resource_relations')
    if (report.errors.length) return failure
  }

  if (snapshot.schemaMigrations?.some(m => m.version === '0010_event_webhooks_sources')) {
    for (const table of ['backup_runs', 'host_alert_rules', 'host_alert_episodes', 'event_webhook_subscriptions', 'event_webhook_deliveries']) {
      if (!Array.isArray(snapshot.tables[table])) report.errors.push('PG snapshot is missing ' + table)
      const seq = snapshot.sequences?.[table]
      if (!seq || !/^[1-9]\d{0,18}$/.test(seq.lastValue) || typeof seq.isCalled !== 'boolean') {
        report.errors.push('PG snapshot is missing sequence ' + table)
      }
    }
    if (report.errors.length) return failure
  }

  if (snapshot.schemaMigrations?.some(m => m.version === '0009_events')) {
    for (const table of ['event_publish_state', 'domain_events', 'event_handlings', 'event_task_links', 'event_subscriptions', 'event_checkpoints']) {
      if (!Array.isArray(snapshot.tables[table])) report.errors.push('PG snapshot is missing ' + table)
    }
    for (const table of ['domain_events', 'event_task_links', 'event_subscriptions']) {
      const seq = snapshot.sequences?.[table]
      if (!seq || !/^[1-9]\d{0,18}$/.test(seq.lastValue) || typeof seq.isCalled !== 'boolean') {
        report.errors.push('PG snapshot is missing sequence ' + table)
      }
    }
    if (report.errors.length) return failure
  }

  if (snapshot.schemaMigrations?.some(m => m.version === '0008_projects_collab')) {
    for (const table of ['projects', 'project_links', 'task_progress_notes', 'agent_proposals']) {
      if (!Array.isArray(snapshot.tables[table])) report.errors.push('PG snapshot is missing ' + table)
      const seq = snapshot.sequences?.[table]
      if (!seq || !/^[1-9]\d{0,18}$/.test(seq.lastValue) || typeof seq.isCalled !== 'boolean') {
        report.errors.push('PG snapshot is missing sequence ' + table)
      }
    }
    if (report.errors.length) return failure
  }

  if (snapshot.schemaMigrations?.some(m => m.version === '0007_tasks')) {
    for (const table of ['tasks', 'task_dependencies', 'task_activities']) {
      if (!Array.isArray(snapshot.tables[table])) report.errors.push('PG snapshot is missing ' + table)
    }
    for (const table of ['tasks', 'task_activities']) {
      const seq = snapshot.sequences?.[table]
      if (!seq || !/^[1-9]\d{0,18}$/.test(seq.lastValue) || typeof seq.isCalled !== 'boolean') {
        report.errors.push('PG snapshot is missing sequence ' + table)
      }
    }
    if (report.errors.length) return failure
  }
  if (snapshot.schemaMigrations?.some(m => m.version === '0006_inbox')) {
    const seq = snapshot.sequences?.inbox_items
    if (!Array.isArray(snapshot.tables.inbox_items) || !seq || !/^[1-9]\d{0,18}$/.test(seq.lastValue) || typeof seq.isCalled !== 'boolean') {
      report.errors.push('PG snapshot is missing inbox_items or its sequence')
      return failure
    }
  }

  if (snapshot.schemaMigrations?.some(m => m.version === '0005_agent_access')) {
    for (const table of ['notes', 'attachments']) {
      const seq = snapshot.sequences?.[table]
      if (!seq || !/^[1-9]\d{0,18}$/.test(seq.lastValue) || typeof seq.isCalled !== 'boolean') {
        report.errors.push('PG snapshot is missing a valid sequence for ' + table)
      }
    }
    for (const table of ['agent_tokens', 'agent_audit']) {
      if (!Array.isArray(snapshot.tables[table])) report.errors.push('PG snapshot is missing ' + table)
    }
    if (!Array.isArray(snapshot.tables.notes) || snapshot.tables.notes.some(row => !Number.isInteger(row.version))) {
      report.errors.push('PG snapshot is missing notes.version')
    }
    if (report.errors.length) return failure
  }

  if (snapshot.schemaMigrations?.some(m => m.version === '0004_notifications')) {
    for (const table of ['notification_channels', 'notification_deliveries']) {
      if (!Array.isArray(snapshot.tables[table])) report.errors.push('PG snapshot is missing ' + table)
    }
    if (report.errors.length) return failure
  }

  const hasIncidents = snapshot.schemaMigrations?.some(m => m.version === '0003_incidents')
  if (hasIncidents) {
    for (const table of ['incidents', 'incident_cursor']) {
      if (!Array.isArray(snapshot.tables[table])) report.errors.push('PG snapshot is missing ' + table)
    }
    if (report.errors.length) return failure
  }

  return { ok: true as const, snapshot, verifiedEntries, report, archiveSha256, manifest }
}

async function restoreVerified(
  opts: Omit<RestorePgBackupOptions, 'file'>,
  { snapshot, verifiedEntries, report }: Extract<Awaited<ReturnType<typeof readPgBackup>>, { ok: true }>,
): Promise<RestorePgBackupReport> {
  const hasIncidents = snapshot.schemaMigrations?.some(m => m.version === '0003_incidents')
  const batchSize = Math.max(1, Math.min(opts.batchSize ?? 200, 1000))
  if (opts.runMigrations ?? true) {
    await migratePg(opts.pool)
  }

  // 单事务原子恢复全部业务表 + 序列校准
  await opts.pool.withClient(async (client) => {
    await client.query('BEGIN')
    try {
      if (opts.truncateTarget ?? true) {
        const rev = [...PG_BACKUP_TABLES].reverse().join(', ')
        await client.query(`TRUNCATE TABLE ${rev} CASCADE`)
      } else if (snapshot.tables.event_publish_state?.length) {
        // 空 schema 也有 0009 的初始行。仅替换未推进的种子，其他冲突仍须中止恢复。
        await client.query('DELETE FROM event_publish_state WHERE id = 1 AND last_seq = 0 AND retention_floor_seq = 0')
      }

      for (const tbl of PG_BACKUP_TABLES) {
        const rows = snapshot.tables[tbl] ?? []
        report.tableCounts[tbl] = rows.length
        if (rows.length === 0) continue

        // 按第一行的列集合执行批量插入
        const cols = Object.keys(rows[0]!)
        // 归档列名只能作为标识符，不能作为 SQL 片段。
        const identifiers = cols.map(col => '"' + col.replaceAll('"', '""') + '"')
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
            `INSERT INTO ${tbl} (${identifiers.join(', ')}) VALUES ${placeholders.join(', ')}`,
            params,
          )
        }
      }

      if (!hasIncidents) {
        await client.query(`INSERT INTO incident_cursor(monitor_id, heartbeat_id)
          SELECT monitor_id, MAX(id) FROM heartbeats GROUP BY monitor_id
          ON CONFLICT (monitor_id) DO NOTHING`)
      }
      if (!snapshot.tables.event_publish_state?.length) {
        await client.query(`INSERT INTO event_publish_state (id, last_seq, retention_floor_seq)
          VALUES (1, 0, 0) ON CONFLICT (id) DO NOTHING`)
      }

      for (const tbl of PG_IDENTITY_TABLES) {
        // 授权和上传回执在资源删除后仍然存在，不能把旧 ID 发给新资源。
        const seq = snapshot.sequences?.[tbl]
        const floor = PG_HIGH_WATER_IDENTITY_TABLES.has(tbl) && seq?.isCalled ? seq.lastValue : '0'
        await client.query(
          `SELECT setval(
             pg_get_serial_sequence(current_schema() || '.' || $1, 'id'),
             GREATEST(COALESCE((SELECT MAX(id) FROM ${tbl}), 0), 1, $2::bigint),
             ($2::bigint > 0 OR EXISTS (SELECT 1 FROM ${tbl}))
           )`,
          [tbl, floor],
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
