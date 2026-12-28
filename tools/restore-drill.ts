#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { parseArgs } from 'node:util'
import { exportPgSnapshot, PG_BACKUP_TABLES, type PgSnapshotPayload } from '../server/contexts/backup/infrastructure/pg-backup-collect.js'
import { preparePgDrill } from '../server/contexts/backup/infrastructure/pg-backup-restore.js'
import { loadMigrationFiles, resolveMigrationsDir } from '../server/db/pg/migrator.js'
import { PG_HIGH_WATER_IDENTITY_TABLES, PG_IDENTITY_TABLES } from '../server/db/pg/verify-migration.js'
import { withDrillCluster } from './drill-cluster.js'

const usage = 'node --import tsx tools/restore-drill.ts --backup <file.tar.gz> [--dry-run]'

function options() {
  const { values } = parseArgs({ options: {
    backup: { type: 'string', multiple: true },
    'dry-run': { type: 'boolean' },
  } })
  if (values.backup?.length !== 1 || !values.backup[0]) throw new Error('usage')
  // 即使传入回环地址也拒绝。只读预检从不启动或连接数据库。
  if (!values['dry-run'] && Object.entries(process.env).some(([key, value]) =>
    value && /^(?:DATABASE_URL|TEST_DATABASE_URL|PG(?:HOST|HOSTADDR|PORT|DATABASE|USER|PASSWORD|SERVICE|SERVICEFILE|DATA|OPTIONS))$/i.test(key),
  )) throw new Error('external-target')
  return { file: values.backup[0], dryRun: Boolean(values['dry-run']) }
}

class CheckFailed extends Error {}

function checkMigrations(snapshot: PgSnapshotPayload) {
  const files = loadMigrationFiles(resolveMigrationsDir())
  const applied = snapshot.schemaMigrations
  if (!files.length || !Array.isArray(applied) || applied.length !== files.length ||
      files.some(({ version, checksum }, i) =>
        applied[i]?.version !== version || applied[i]?.checksum !== checksum)) {
    throw new CheckFailed('migration-mismatch')
  }
  return files.map(m => m.version)
}

// PG 的 ::text 时间带源时区和微秒。统一到 UTC 后仍保留毫秒以下三位。
function normalizeTime(value: string) {
  const match = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)(?:\.(\d{1,6}))?([+-]\d\d)(:\d\d)?$/.exec(value)
  if (!match) return value
  const seconds = Date.parse(match[1].replace(' ', 'T') + match[3] + (match[4] ?? ':00'))
  if (!Number.isFinite(seconds)) throw new CheckFailed('invalid-timestamp')
  return new Date(seconds).toISOString().slice(0, 19) + '.' + (match[2] ?? '').padEnd(6, '0') + 'Z'
}

function digest(table: string, rows: Record<string, unknown>[]) {
  // 排序逐行摘要，保留重复行，避免依赖 SELECT 的物理顺序或 JSONB 键顺序。
  const hashes = rows.map(row => {
    const json = JSON.stringify(row, function (key, value) {
      if (typeof value === 'string' && (key.endsWith('_at') || key === 'missing_since' || key === 'leased_until') &&
          (table === 'incidents' || table === 'task_dependencies' || table === 'push_watch' || table === 'inbox_items' || table === 'tasks' || table === 'task_activities' || table === 'projects' || table === 'project_links' || table === 'task_progress_notes' || table === 'agent_proposals' || table === 'domain_events' || table === 'event_task_links' || table === 'event_subscriptions' || table === 'backup_runs' || table === 'host_alert_rules' || table === 'host_alert_episodes' || table === 'event_webhook_subscriptions' || table === 'event_webhook_deliveries')) return normalizeTime(value)
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        return Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]))
      }
      return value
    })
    return createHash('sha256').update(json).digest('hex')
  })
  const hash = createHash('sha256')
  for (const h of hashes.sort()) hash.update(h)
  return hash.digest('hex')
}

async function drill({ file, dryRun }: ReturnType<typeof options>) {
  const prepared = await preparePgDrill(file)
  if (!prepared.ok) throw new CheckFailed('invalid-archive-or-snapshot')
  const { snapshot, manifest } = prepared
  if (typeof snapshot.instanceId !== 'string' || !snapshot.instanceId || snapshot.instanceId !== manifest.instanceId ||
      typeof snapshot.createdAt !== 'string' ||
      !Number.isFinite(Date.parse(snapshot.createdAt)) || snapshot.createdAt !== manifest.createdAt) {
    throw new CheckFailed('manifest-mismatch')
  }
  const migrations = checkMigrations(snapshot)
  const counts: Record<string, number> = {}
  for (const table of PG_BACKUP_TABLES) {
    const rows = snapshot.tables[table]
    if (!Array.isArray(rows)) throw new CheckFailed('missing-table/' + table)
    counts[table] = rows.length
  }
  if (Object.keys(snapshot.tables).length !== PG_BACKUP_TABLES.length) throw new CheckFailed('unexpected-table')
  const summary = {
    ok: true, dryRun, archiveSha256: prepared.archiveSha256, migrations, tables: PG_BACKUP_TABLES.length, counts,
    externalObjects: manifest.external?.objects?.length ?? 0,
  }
  if (dryRun) return { ...summary, restored: false }

  return withDrillCluster(async (pool, postgres) => {
    const restored = await prepared.restore(pool).catch(() => { throw new CheckFailed('restore-failed') })
    if (!restored.ok) throw new CheckFailed('restore-failed')
    const catalog = await pool.query<{ name: string }>(
      "SELECT tablename AS name FROM pg_tables WHERE schemaname = current_schema() AND tablename NOT IN ('schema_migrations', 'background_jobs')",
    )
    if (catalog.rows.length !== PG_BACKUP_TABLES.length ||
        catalog.rows.some(({ name }) => !Object.hasOwn(counts, name))) throw new CheckFailed('table-set')
    const actual = await exportPgSnapshot(pool, new Date(), 'drill')
    checkMigrations(actual)
    const checksums: Record<string, string> = {}
    for (const table of PG_BACKUP_TABLES) {
      const rows = actual.tables[table]
      if (rows.length !== counts[table]) throw new CheckFailed('row-count/' + table)
      const checksum = digest(table, rows)
      if (checksum !== digest(table, snapshot.tables[table])) throw new CheckFailed('checksum/' + table)
      checksums[table] = checksum
    }
    // 便签和附件的历史授权可能指向已删除 ID，必须同时保留原序列上界。
    for (const table of PG_IDENTITY_TABLES) {
      const seq = actual.sequences[table]
      const rows = actual.tables[table]
      const original = snapshot.sequences[table]
      const reserved = PG_HIGH_WATER_IDENTITY_TABLES.has(table) && original.isCalled
      let max = reserved ? BigInt(original.lastValue) : 1n
      for (const row of rows) {
        const id = BigInt(String(row.id))
        if (id > max) max = id
      }
      if (seq?.lastValue !== String(max) || seq.isCalled !== (reserved || Boolean(rows.length))) {
        throw new CheckFailed('sequence/' + table)
      }
    }
    return { ...summary, restored: true, postgres, checksums, sequences: PG_IDENTITY_TABLES.length }
  })
}

async function main() {
  let args
  try {
    args = options()
  } catch (err) {
    const error = err instanceof Error && err.message === 'external-target' ? err.message : 'usage'
    console.error(JSON.stringify({ ok: false, error, usage }))
    process.exitCode = 2
    return
  }
  try {
    console.log(JSON.stringify(await drill(args)))
  } catch (err) {
    // 禁止将归档内容、文件名、连接串或 PG 的原始异常写入演练日志。
    const known = ['PG_BIN_DIR', 'port', 'initdb', 'pg_ctl', 'isolation', 'cleanup']
    const error = err instanceof CheckFailed || (err instanceof Error && known.includes(err.message))
      ? err.message : 'archive-or-restore-failed'
    console.error(JSON.stringify({ ok: false, error }))
    process.exitCode = 1
  }
}

await main()
