import { createHash, randomUUID } from 'node:crypto'
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import { createGzip, gzipSync } from 'node:zlib'
import { PG_IDENTITY_TABLES } from '../../../db/pg/verify-migration.js'
import type { PgPoolHandle } from '../../../db/pg/pool.js'
import {
  dayStamp,
  heartbeatCsv,
  pgBackupFileName,
  SERVICES_MEMBER,
  type HeartbeatRow,
  type Manifest,
  type ManifestExternal,
  type ManifestLedger,
} from '../domain/core.js'
import { fileHashAndSize, ROOT_CONFIGS } from './files-meta.js'
import { resolveConfigPaths } from './config-paths.js'
import { writeTarStream, type StreamTarEntry } from './tar.js'

export const PG_SNAPSHOT_MEMBER = 'pg-snapshot.json'
export const PG_SNAPSHOT_FORMAT = 'pinfolio-pg17-snapshot-v1'

/** 64 张 PG 业务表按严格外键依赖拓扑顺序排列（0.9.0 基线 52 表 + 0011 关系两表 + 0012 智能收件箱两表 + 0013 自动化三表 + 0014 保存视图两表 + 0015 队列尝试及回执两表 + 0016 收件箱上传意图表） */
export const PG_BACKUP_TABLES = [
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
  'push_watch',
  'incidents',
  'incident_cursor',
  'notification_channels',
  'notification_deliveries',
  'agent_tokens',
  'agent_audit',
  'inbox_items',
  'inbox_attachments',
  'inbox_enrichments',
  'inbox_upload_intents',
  'tasks',
  'task_dependencies',
  'task_activities',
  'queue_attempts',
  'queue_receipts',
  'projects',
  'project_links',
  'task_progress_notes',
  'agent_proposals',
  'event_publish_state',
  'domain_events',
  'event_handlings',
  'event_task_links',
  'event_subscriptions',
  'event_checkpoints',
  'backup_runs',
  'host_alert_rules',
  'host_alert_episodes',
  'event_webhook_subscriptions',
  'event_webhook_deliveries',
  'resource_relations', 'relation_receipts',
  'automation_rules', 'automation_runs', 'automation_actions',
  'saved_views',
  'dashboard_widgets',
  'heartbeats',
  'mail_accounts',
  'mail_local_read',
  'mail_messages',
  'mail_bodies',
  'mail_sync_state',
  'host_metrics',
  'host_configs',
  'service_servers',
  'services',
  'service_deployments',
  'service_revisions',
] as const

export type PgBackupTable = (typeof PG_BACKUP_TABLES)[number]

export interface PgSnapshotPayload {
  format: typeof PG_SNAPSHOT_FORMAT
  createdAt: string
  instanceId: string
  schemaMigrations: Array<{ version: string; checksum: string; applied_at: string }>
  tables: Record<string, Array<Record<string, unknown>>>
  sequences: Record<string, { lastValue: string; isCalled: boolean }>
}

export interface CollectPgStreamOptions {
  pool: PgPoolHandle
  dataDir: string
  date: Date
  instanceId: string
  externalDriver?: 'local' | 's3'
  externalBucket?: string
  externalPrefix?: string
}

export interface CollectPgBackupOptions extends CollectPgStreamOptions {
  outputDir: string
  fileName?: string
}

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex')

function normalizeJsonRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(row)) {
    if (v instanceof Date) out[k] = v.toISOString()
    else if (typeof v === 'bigint') out[k] = v.toString()
    else out[k] = v
  }
  return out
}

function buildCompatibleServicesJson(tables: Record<string, Array<Record<string, unknown>>>): string | null {
  const servers = (tables.service_servers ?? []).map((s) => ({
    id: s.id,
    name: s.name,
    vendor: s.vendor ?? '',
    ip: s.ip ?? '',
    user: s.ssh_user ?? '',
    ...(s.note != null ? { note: s.note } : {}),
    ...(s.doc != null ? { doc: s.doc } : {}),
    ...(s.asset_id != null ? { assetId: Number(s.asset_id) } : {}),
    ...(s.monitor_id != null ? { monitorId: Number(s.monitor_id) } : {}),
    monitors: Array.isArray(s.monitors) ? s.monitors : [],
  }))
  const services = (tables.services ?? []).map((s) => ({
    id: s.id,
    name: s.name,
    kind: s.kind ?? 'service',
    summary: s.summary ?? '',
    ...(s.doc != null ? { doc: s.doc } : {}),
    ...(s.asset_id != null ? { assetId: Number(s.asset_id) } : {}),
    ...(s.monitor_id != null ? { monitorId: Number(s.monitor_id) } : {}),
  }))
  const deploys = (tables.service_deployments ?? []).map((d) => ({
    server: d.server_id,
    service: d.service_id,
    path: d.path,
    runtime: d.runtime ?? '',
    ...(d.port != null ? { port: d.port } : {}),
    monitor: Array.isArray(d.monitors) ? d.monitors : [],
    ...(d.url != null ? { url: d.url } : {}),
    ...(d.note != null ? { note: d.note } : {}),
    autostart: Boolean(d.autostart),
    ...(d.asset_id != null ? { assetId: Number(d.asset_id) } : {}),
    ...(d.monitor_id != null ? { monitorId: Number(d.monitor_id) } : {}),
  }))
  if (!servers.length && !services.length && !deploys.length) return null
  const labelRow = (tables.settings ?? []).find((r) => r.key === 'services.monitorLabels')
  let monitors: Record<string, string> = {}
  if (typeof labelRow?.value === 'string' && labelRow.value) {
    try {
      const parsed = JSON.parse(labelRow.value)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        monitors = parsed as Record<string, string>
      }
    } catch {
      /* ignore malformed JSON */
    }
  }
  return JSON.stringify({ servers, services, deploys, monitors }, null, 2) + '\n'
}

function buildCompatibleMetricsJson(tables: Record<string, Array<Record<string, unknown>>>): string | null {
  const baseRow = (tables.settings ?? []).find((r) => r.key === 'metrics.base')
  const hosts = (tables.host_configs ?? []).map((h) => ({
    id: h.id,
    label: h.label,
    note: h.note ?? '',
    paused: Boolean(h.paused),
    units: Array.isArray(h.units) ? h.units : [],
    disks: Array.isArray(h.disks) ? h.disks : [],
    ...(h.address != null ? { address: h.address } : {}),
    monitors: Array.isArray(h.monitors) ? h.monitors : [],
    ...(h.group_id != null ? { group: Number(h.group_id) } : {}),
    ...(h.expires != null ? { expires: h.expires } : {}),
  }))
  const base = typeof baseRow?.value === 'string' ? baseRow.value : ''
  if (!base && !hosts.length) return null
  return JSON.stringify({ base, hosts }, null, 2) + '\n'
}

/**
 * 在单一 `REPEATABLE READ READ ONLY` 事务快照中导出 PG17 全量业务表与兼容台账（零外部二进制依赖）。
 */
export async function exportPgSnapshot(
  pool: PgPoolHandle,
  date: Date,
  instanceId: string,
): Promise<PgSnapshotPayload> {
  return pool.withClient(async (client) => {
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
    try {
      const migRes = await client.query<{ version: string; checksum: string; applied_at: string | Date }>(
        'SELECT version, checksum, applied_at FROM schema_migrations ORDER BY version ASC',
      )
      const PAGED_TABLES: Partial<Record<PgBackupTable, string[]>> = {
        heartbeats: ['id'],
        incidents: ['id'],
        notification_channels: ['id'],
        notification_deliveries: ['id'],
        agent_tokens: ['id'],
        agent_audit: ['id'],
        inbox_items: ['id'],
        tasks: ['id'],
        task_dependencies: ['task_id', 'depends_on_task_id'],
        task_activities: ['id'],
        domain_events: ['id'],
        event_task_links: ['id'],
        event_subscriptions: ['id'],
        backup_runs: ['id'],
        host_alert_rules: ['id'],
        host_alert_episodes: ['id'],
        event_webhook_subscriptions: ['id'],
        event_webhook_deliveries: ['id'],
        automation_rules: ['id'], automation_runs: ['id'], automation_actions: ['run_id', 'action_id'],
        resource_relations: ['id'], relation_receipts: ['key_hash'],
        mail_messages: ['account_id', 'folder', 'uid'],
        mail_bodies: ['account_id', 'folder', 'uid'],
        host_metrics: ['host', 'ts'],
      }
      const PAGE_SIZE = 1000
      const tables: Record<string, Array<Record<string, unknown>>> = {}
      for (const tbl of PG_BACKUP_TABLES) {
        const keys = PAGED_TABLES[tbl]
        if (!keys) {
          // 保留 PG 微秒精度，避免恢复后首次断报和截止时刻被 JS Date 截短。
          const columns = tbl === 'push_watch'
            ? 'monitor_id, grace_s, armed_at::text, last_received_at::text, missing_since::text, notified_at::text'
            : '*'
          const res = await client.query<Record<string, unknown>>(`SELECT ${columns} FROM ${tbl}`)
          tables[tbl] = res.rows.map(normalizeJsonRow)
        } else {
          const collected: Array<Record<string, unknown>> = []
          // 游标取自驱动原始行，BIGINT 不经 Number 转换。
          const columns = keys.join(', ')
          const params = keys.map((_, i) => '$' + (i + 2)).join(', ')
          let cursor: unknown[] = []
          for (;;) {
            const where = cursor.length ? ` WHERE (${columns}) > (${params})` : ''
            const res = await client.query<Record<string, unknown>>(
              `SELECT ${tbl === 'incidents' ? '*, opened_at::text, last_at::text, ended_at::text' :
                tbl === 'tasks' ? '*, due_at::text, created_at::text, updated_at::text, submitted_at::text, completed_at::text, cancelled_at::text' :
                tbl === 'task_dependencies' || tbl === 'task_activities' ? '*, created_at::text' :
                tbl === 'inbox_items' ? '*, captured_at::text, updated_at::text, converted_at::text, dismissed_at::text' :
                tbl === 'domain_events' ? '*, occurred_at::text, recorded_at::text' :
                tbl === 'event_task_links' ? '*, created_at::text' :
                tbl === 'event_subscriptions' ? '*, created_at::text, updated_at::text' :
                tbl === 'backup_runs' ? '*, started_at::text, finished_at::text' :
                tbl === 'host_alert_rules' ? '*, created_at::text, updated_at::text' :
                tbl === 'host_alert_episodes' ? '*, opened_at::text, closed_at::text, updated_at::text' :
                tbl === 'event_webhook_subscriptions' ? '*, prev_secret_expires_at::text, created_at::text, updated_at::text' :
                tbl === 'resource_relations' ? '*, created_at::text' :
                tbl === 'event_webhook_deliveries' ? '*, next_attempt_at::text, leased_until::text, created_at::text, updated_at::text' : '*'} FROM ${tbl}${where} ORDER BY ${columns} LIMIT $1`,
              [PAGE_SIZE, ...cursor],
            )
            for (const row of res.rows) collected.push(normalizeJsonRow(row))
            if (res.rows.length < PAGE_SIZE) break
            cursor = keys.map((key) => res.rows[res.rows.length - 1][key])
          }
          tables[tbl] = collected
        }
      }

      const sequences: Record<string, { lastValue: string; isCalled: boolean }> = {}
      for (const tbl of PG_IDENTITY_TABLES) {
        const seqNameRes = await client.query<{ seq: string | null }>(
          "SELECT pg_get_serial_sequence(current_schema() || '.' || $1, 'id') AS seq",
          [tbl],
        )
        const seqName = seqNameRes.rows[0]?.seq
        if (!seqName) continue
        const seqRes = await client.query<{ last_value: string | number; is_called: boolean }>(
          `SELECT last_value, is_called FROM ${seqName}`,
        )
        const row = seqRes.rows[0]
        if (row && row.last_value !== null && row.last_value !== undefined) {
          sequences[tbl] = {
            lastValue: String(row.last_value),
            isCalled: Boolean(row.is_called),
          }
        }
      }

      await client.query('COMMIT')
      return {
        format: PG_SNAPSHOT_FORMAT,
        createdAt: date.toISOString(),
        instanceId,
        schemaMigrations: migRes.rows.map((r) => ({
          version: r.version,
          checksum: r.checksum,
          applied_at: r.applied_at instanceof Date ? r.applied_at.toISOString() : String(r.applied_at),
        })),
        tables,
        sequences,
      }
    } catch (err) {
      try {
        await client.query('ROLLBACK')
      } catch (rbErr) {
        client.markBroken?.(rbErr instanceof Error ? rbErr : new Error(String(rbErr)))
      }
      throw err
    }
  })
}

export async function collectPgStreamEntries(opts: CollectPgStreamOptions): Promise<{
  entries: StreamTarEntry[]
  manifest: Manifest
  snapshot: PgSnapshotPayload
}> {
  const { pool, dataDir, date, instanceId } = opts
  const entries: StreamTarEntry[] = []
  const members: Array<{ name: string; size: number; sha256: string }> = []

  const pushBuf = (name: string, data: Buffer) => {
    entries.push({ name, size: data.length, data, mtime: date })
    members.push({ name, size: data.length, sha256: sha256(data) })
  }
  const pushFile = async (name: string, filePath: string) => {
    const meta = await fileHashAndSize(filePath)
    entries.push({ name, size: meta.size, filePath, mtime: date })
    members.push({ name, size: meta.size, sha256: meta.sha256 })
  }

  const snapshot = await exportPgSnapshot(pool, date, instanceId)
  pushBuf(PG_SNAPSHOT_MEMBER, Buffer.from(JSON.stringify(snapshot), 'utf8'))

  // 当日心跳归档 CSV
  const dayStart = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
  const dayEnd = dayStart + 86_400_000
  const monNames = new Map<number, string>()
  for (const m of snapshot.tables.monitors ?? []) {
    monNames.set(Number(m.id), String(m.name ?? ''))
  }
  const beats: HeartbeatRow[] = (snapshot.tables.heartbeats ?? [])
    .filter((h) => {
      const t = Date.parse(String(h.time ?? ''))
      return Number.isFinite(t) && t >= dayStart && t < dayEnd
    })
    .map((h) => ({
      time: String(h.time ?? ''),
      monitor_id: Number(h.monitor_id),
      monitor_name: monNames.get(Number(h.monitor_id)) ?? '',
      status: Number(h.status ?? 0),
      msg: String(h.msg ?? ''),
      ping: h.ping == null ? null : Number(h.ping),
    }))
  if (beats.length) {
    pushBuf('heartbeats-' + dayStamp(date) + '.csv.gz', gzipSync(Buffer.from(heartbeatCsv(beats))))
  }

  // monitors.json 兼容摘要
  const monitorSummary = (snapshot.tables.monitors ?? []).map((m) => ({
    id: Number(m.id),
    name: m.name,
    active: Boolean(m.active),
    type: m.type,
    url: m.url ?? null,
    hostname: m.hostname ?? null,
    port: m.port == null ? null : Number(m.port),
    interval: Number(m.interval ?? 60),
    description: m.description ?? '',
  }))
  if (monitorSummary.length) {
    pushBuf('monitors.json', Buffer.from(JSON.stringify(monitorSummary, null, 2)))
  }

  // 兼容 JSON 台账（services.json / metrics.json）
  const servicesJson = buildCompatibleServicesJson(snapshot.tables)
  let manifestLedger: ManifestLedger
  if (servicesJson) {
    pushBuf(SERVICES_MEMBER, Buffer.from(servicesJson, 'utf8'))
    manifestLedger = {
      member: SERVICES_MEMBER,
      status: 'ok',
      source: 'pg:service_servers+services+service_deployments',
    }
  } else {
    manifestLedger = {
      member: SERVICES_MEMBER,
      status: 'missing',
      source: 'pg:service_servers+services+service_deployments',
      reason: 'empty',
    }
  }

  const metricsJson = buildCompatibleMetricsJson(snapshot.tables)
  if (metricsJson) {
    pushBuf('data/metrics.json', Buffer.from(metricsJson, 'utf8'))
  }

  // secret.key（若存在于 dataDir）
  const secretPath = join(dataDir, 'secret.key')
  if (existsSync(secretPath) && statSync(secretPath).isFile()) {
    await pushFile('data/secret.key', secretPath)
  }

  // 根配置文件
  for (const path of resolveConfigPaths(ROOT_CONFIGS, { dataDir, cwd: process.cwd() })) {
    await pushFile(basename(path), path)
  }

  // 本地 uploads/
  const uploads = join(dataDir, 'uploads')
  if (existsSync(uploads)) {
    for (const name of readdirSync(uploads).sort()) {
      const p = join(uploads, name)
      if (name.startsWith('.') || !statSync(p).isFile()) continue
      await pushFile('data/uploads/' + name, p)
    }
  }

  // 外部对象存储附件清单
  const s3Objects = (snapshot.tables.attachments ?? [])
    .filter((a) => a.storage === 's3' && typeof a.object_key === 'string' && a.object_key)
    .map((a) => ({
      key: String(a.object_key),
      bytes: Number(a.bytes ?? 0),
      sha256: a.sha256 == null ? null : String(a.sha256),
    }))
  const driver = opts.externalDriver ?? (s3Objects.length > 0 ? 's3' : 'local')
  const manifestExternal: ManifestExternal = {
    driver,
    credentialSource: driver === 's3' ? 'env' : 'none',
    ...(driver === 's3' && opts.externalBucket ? { bucket: opts.externalBucket } : {}),
    ...(driver === 's3' && opts.externalPrefix ? { prefix: opts.externalPrefix } : {}),
    objects: s3Objects,
  }

  const manifest: Manifest = {
    instanceId,
    createdAt: date.toISOString(),
    members,
    ledger: manifestLedger,
    external: manifestExternal,
  }
  const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2))
  entries.unshift({ name: 'manifest.json', size: manifestBuf.length, data: manifestBuf, mtime: date })
  return { entries, manifest, snapshot }
}

/**
 * 打包 PG17 逻辑快照为流式 `tar.gz` + `.manifest.json` 边车文件（原子 rename 落盘）。
 */
export async function collectPgBackup(opts: CollectPgBackupOptions): Promise<{
  file: string
  manifestFile: string
  manifest: Manifest
  size: number
  sha256: string
}> {
  mkdirSync(opts.outputDir, { recursive: true })
  const finalName = opts.fileName ?? pgBackupFileName(opts.date)
  const finalFile = join(opts.outputDir, finalName)
  const manifestFile = finalFile + '.manifest.json'
  const tmpFile = join(opts.outputDir, `.tmp-pg-${process.pid}-${randomUUID()}.tar.gz`)

  const { entries, manifest } = await collectPgStreamEntries(opts)

  const gzip = createGzip({ level: 6 })
  const ws = createWriteStream(tmpFile, { flags: 'wx' })
  const hash = createHash('sha256')
  let size = 0

  const finishPromise = new Promise<void>((resolve, reject) => {
    ws.once('error', reject)
    gzip.once('error', reject)
    ws.once('close', () => resolve())
  })
  void finishPromise.catch(() => {})

  gzip.on('data', (chunk: Buffer) => {
    hash.update(chunk)
    size += chunk.length
  })
  gzip.pipe(ws)

  try {
    await writeTarStream(entries, gzip)
    gzip.end()
    await finishPromise
    renameSync(tmpFile, finalFile)
    writeFileSync(manifestFile, JSON.stringify(manifest, null, 2), 'utf8')
    return { file: finalFile, manifestFile, manifest, size, sha256: hash.digest('hex') }
  } catch (err) {
    gzip.destroy()
    try { rmSync(tmpFile, { force: true }) } catch { /* ignore */ }
    throw err
  }
}
