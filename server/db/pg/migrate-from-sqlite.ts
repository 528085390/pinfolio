import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PgHostsConfigRepository } from '../../contexts/hosts/infrastructure/pg-hosts-config-repository.js'
import { PgServicesRepository } from '../../contexts/services/infrastructure/pg-services-repository.js'
import { migratePg } from './migrator.js'
import type { PgPoolHandle } from './pool.js'
import { PgUnitOfWork } from './uow.js'
import {
  PG_IDENTITY_TABLES,
  TABLE_COLUMN_TYPES,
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

// 保持 v11 摘要契约不变，追加表单独按显式列迁入。
// 已结束故障可以属于已删除的观测项。游标引用的历史心跳也可能已按保留期清理。
const validMonitor = 'monitor_id IN (SELECT id FROM monitors)'
const validIncident = `(ended_at IS NOT NULL OR ${validMonitor})`
const additionalTables = [
  { version: 12, table: 'push_watch', filter: validMonitor, columns: 'monitor_id, grace_s, armed_at, last_received_at, missing_since, notified_at' },
  { version: 13, table: 'incidents', filter: validIncident, columns: 'id, monitor_id, kind, opened_at, last_at, occurrences, ended_at, end_reason, note_id' },
  { version: 13, table: 'incident_cursor', filter: validMonitor, columns: 'monitor_id, heartbeat_id' },
  { version: 14, table: 'notification_channels', filter: '1=1', columns: 'id, kind, enabled, events, target, gap, retries, timeout' },
  { version: 14, table: 'notification_deliveries', filter: '1=1', columns: 'id, channel_id, event, monitor_id, dedup, status, attempts, due, started, last_error' },
  { version: 15, table: 'agent_tokens', filter: '1=1', columns: 'id, name, description, token_hash, scopes, created_at, expires_at, revoked_at, last_used_at' },
  { version: 15, table: 'agent_audit', filter: '1=1', columns: 'id, agent_id, action, resource_id, occurred_at, status, request_id, key_hash, input_hash, note_version, note_updated_at' },
  { version: 16, table: 'inbox_items', filter: '1=1', columns: 'id, title, content, source_type, source_url, normalized_url, content_fingerprint, priority, tags, status, version, space_key, created_by_kind, created_by_id, created_by_name, target_kind, target_id, origin_item_id, captured_at, updated_at, converted_at, dismissed_at' },
  { version: 17, table: 'tasks', filter: '1=1', columns: 'id, title, description, status, priority, due_date, due_at, assignee_kind, assignee_id, assignee_name, created_by_kind, created_by_id, created_by_name, source_kind, source_id, project_id, result_note_id, delivery_summary, review_note, version, created_at, updated_at, submitted_at, completed_at, cancelled_at' },
  { version: 17, table: 'task_dependencies', filter: '1=1', columns: 'task_id, depends_on_task_id, created_at' },
  { version: 17, table: 'task_activities', filter: '1=1', columns: 'id, task_id, actor_kind, actor_id, actor_name, action, from_status, to_status, summary, task_version, request_id, created_at' },
  { version: 18, table: 'projects', filter: '1=1', columns: 'id, name, description, archived, version, created_at, updated_at, archived_at' },
  { version: 18, table: 'project_links', filter: '1=1', columns: 'id, project_id, kind, resource_id, created_at' },
  { version: 18, table: 'task_progress_notes', filter: '1=1', columns: 'id, task_id, actor_kind, actor_id, actor_name, body, reverted_by_id, reverts_note_id, task_version, request_id, created_at' },
  { version: 18, table: 'agent_proposals', filter: '1=1', columns: 'id, task_id, project_id, actor_kind, actor_id, actor_name, action_type, risk_level, summary, evidence_refs, status, version, created_at, updated_at' },
  { version: 19, table: 'event_publish_state', filter: '1=1', columns: 'id, last_seq, retention_floor_seq' },
  { version: 19, table: 'domain_events', filter: '1=1', columns: 'id, publish_seq, type, source, source_key, resource_kind, resource_id, occurred_at, recorded_at, severity, schema_version, summary, payload_json' },
  { version: 19, table: 'event_handlings', filter: '1=1', columns: 'event_id, status, version, updated_by_actor, reason, updated_at' },
  { version: 19, table: 'event_task_links', filter: '1=1', columns: 'id, event_id, task_id, dedup_key, created_by_actor, created_at' },
  { version: 19, table: 'event_subscriptions', filter: '1=1', columns: 'id, owner_type, agent_id, name, sources_json, types_json, severities_json, filter_version, authz_version, start_mode, active, created_at, updated_at' },
  { version: 19, table: 'event_checkpoints', filter: '1=1', columns: 'subscription_id, acked_seq, delivered_seq, filter_version, authz_version, updated_at' },
  { version: 21, table: 'resource_relations', filter: '1=1', columns: 'id, from_kind, from_id, to_kind, to_id, relation_type, origin, version, created_at, created_by, invalid_from, invalid_to' },
  { version: 21, table: 'relation_receipts', filter: '1=1', columns: 'key_hash, input_hash, result' },
  { version: 20, table: 'backup_runs', filter: '1=1', columns: 'id, run_key, trigger, status, started_at, finished_at, error_summary, archive_name, event_emitted' },
  { version: 20, table: 'host_alert_rules', filter: '1=1', columns: 'id, host_id, metric, operator, threshold, recover_threshold, consecutive_samples, severity, enabled, created_at, updated_at' },
  { version: 20, table: 'host_alert_episodes', filter: '1=1', columns: 'id, rule_id, host_id, status, breach_streak, opened_at, closed_at, last_value, updated_at' },
  { version: 20, table: 'event_webhook_subscriptions', filter: '1=1', columns: 'id, name, url, enabled, sources_json, types_json, severities_json, include_resource_ref, secret_enc, secret_fingerprint, prev_secret_enc, prev_secret_expires_at, last_dispatched_seq, created_at, updated_at' },
  { version: 20, table: 'event_webhook_deliveries', filter: '1=1', columns: 'id, subscription_id, event_id, delivery_key, attempt_no, max_attempts, status, next_attempt_at, leased_until, last_http_status, last_error, is_replay, created_at, updated_at' },
  { version: 22, table: 'inbox_attachments', filter: '1=1', columns: 'id, item_id, attachment_id, role, state, name, mime, kind, bytes, sha256, extracted_text, extract_status, created_at, committed_at' },
  { version: 22, table: 'inbox_enrichments', filter: '1=1', columns: 'id, item_id, input_version, content_hash, mode, provider_fingerprint, status, version, attempts, result_json, applied_json, error_code, idempotency_key_hash, idempotency_input_hash, batch_id, created_at, started_at, finished_at, updated_at' },
  { version: 23, table: 'automation_rules', filter: '1=1', columns: 'id, name, enabled, version, spec, start_seq, cursor_seq, created_by, updated_at' },
  { version: 23, table: 'automation_runs', filter: '1=1', columns: 'id, rule_id, event_id, rule_version, snapshot, matched, status, started_at, finished_at, attempt, error' },
  { version: 23, table: 'automation_actions', filter: '1=1', columns: 'run_id, action_id, operation_key, status, attempt, receipt_ref, retry_at, lease_until, started_at, error, history' },
  { version: 24, table: 'saved_views', filter: '1=1', columns: 'id, name, icon, resource_kind, filter_schema_version, filter_json, sort_key, pinned, favorite, position, version, created_at, updated_at' },
  { version: 24, table: 'dashboard_widgets', filter: '1=1', columns: 'id, view_id, layout_order, presentation, item_limit, version, created_at, updated_at' },
  { version: 25, table: 'queue_attempts', filter: '1=1', columns: 'id, task_id, agent_id, worker_id_opaque, attempt_no, lease_id_hash, fencing_epoch, lease_until, last_heartbeat, checkpoint_ref, external_run_id, progress_summary, operation_id, state, version, failure_code, retry_class, release_reason, created_at, finished_at' },
  { version: 25, table: 'queue_receipts', filter: '1=1', columns: 'agent_id, key_hash, input_hash, action, resource_id, attempt_id, receipt_json, created_at' },
  { version: 26, table: 'inbox_upload_intents', filter: '1=1', columns: 'id, item_id, client_intent_key, file_name, expected_bytes, mime, state, attachment_id, error_code, created_at, updated_at, finished_at' },
]

const ALL_TRUNCATE_TABLES = [
  ...additionalTables.map(t => t.table),
  'service_deployments',
  'service_revisions',
  'service_servers',
  'services',
  'host_configs',
  ...([...MIGRATION_TOPOLOGICAL_ORDER].reverse()),
] as const

export interface OrphanDiagnostics {
  mail_messages: number
  mail_bodies: number
  mail_sync_state: number
  mail_local_read: number
  note_attachments: number
  note_tags: number
  asset_tags: number
  push_watch: number
  incidents: number
  incident_cursor: number
  incidents_note_id_nullified: number
  heartbeats: number
  renewal_reminders: number
  notes_asset_id_nullified: number
  attachments_note_id_nullified: number
  asset_renewals_asset_id_nullified: number
  asset_renewals_note_id_nullified: number
  services_fk_nullified: number
  totalSkipped: number
  totalNullified: number
}

export interface ServicesMigrationDiagnostics {
  keptServers: number
  keptServices: number
  keptDeploys: number
  nullifiedFks: number
  warnings: string[]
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
  walDetected: boolean
  warnings: string[]
  orphans: OrphanDiagnostics
  tableCounts: Record<string, number>
  sequencesCalibrated: string[]
  servicesImported: boolean
  servicesDiagnostics?: ServicesMigrationDiagnostics
  metricsImported: boolean
  metricsHostsCount?: number
  strippedNulFields?: number
}

function stripNul(input: string): { value: string; stripped: boolean } {
  if (!input.includes('\0')) return { value: input, stripped: false }
  return { value: input.replaceAll('\0', ''), stripped: true }
}

function toPgValue(
  table: SqliteV11Table,
  col: string,
  raw: unknown,
  type: CanonicalColumnType,
  onNulStripped?: () => void,
): unknown {
  if (raw === null || raw === undefined) {
    if (table === 'mail_sync_state' && col === 'uid_validity') return '0'
    return null
  }
  switch (type) {
    case 'boolean':
      return raw === true || raw === 1 || raw === '1' || raw === 'true'
    case 'json': {
      const rawJson = typeof raw === 'string' ? raw : JSON.stringify(raw)
      const cleaned = stripNul(rawJson)
      if (cleaned.stripped) onNulStripped?.()
      const parsed = JSON.parse(cleaned.value)
      return JSON.stringify(parsed)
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
    case 'text': {
      const cleaned = stripNul(String(raw))
      if (cleaned.stripped) onNulStripped?.()
      return cleaned.value
    }
  }
}

export function openSqliteSafely(
  sqlitePath: string,
  log: (msg: string) => void,
): { db: DatabaseSync; walDetected: boolean; cleanup(): void } {
  const walPath = `${sqlitePath}-wal`
  const shmPath = `${sqlitePath}-shm`
  const hasNonEmptyWal = existsSync(walPath) && statSync(walPath).size > 0

  if (!hasNonEmptyWal) {
    try {
      const db = new DatabaseSync(sqlitePath, { readOnly: true })
      // 触发一次只读探测，提前暴露只读挂载下 WAL header 缺 -shm 导致的无法打开错误
      db.prepare('PRAGMA schema_version').get()
      return {
        db,
        walDetected: false,
        cleanup: () => {
          try { db.close() } catch { /* ignore */ }
        },
      }
    } catch {
      // 只读挂载（:ro）且源库头标记为 WAL 时 SQLite 无法在原目录建 -shm；回退到临时副本只读打开，绝不改动源库
      const tmpDir = mkdtempSync(join(tmpdir(), 'pinfolio-sqlite-ro-'))
      const tmpDbPath = join(tmpDir, basename(sqlitePath))
      copyFileSync(sqlitePath, tmpDbPath)
      if (existsSync(walPath)) copyFileSync(walPath, `${tmpDbPath}-wal`)
      if (existsSync(shmPath)) copyFileSync(shmPath, `${tmpDbPath}-shm`)
      log(`[migrate] 源目录为只读挂载或无法就地建 -shm，已在隔离临时副本打开（源库零改动）`)
      const db = new DatabaseSync(tmpDbPath, { readOnly: true })
      return {
        db,
        walDetected: false,
        cleanup: () => {
          try { db.close() } catch { /* ignore */ }
          try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
        },
      }
    }
  }

  // WAL 模式且存在未 checkpoint 帧：复制到临时目录只读打开，避免 SQLITE_READONLY_CANTINIT 并绝不修改源库
  const tmpDir = mkdtempSync(join(tmpdir(), 'pinfolio-sqlite-wal-'))
  const baseName = basename(sqlitePath)
  const tmpDbPath = join(tmpDir, baseName)
  copyFileSync(sqlitePath, tmpDbPath)
  copyFileSync(walPath, `${tmpDbPath}-wal`)
  if (existsSync(shmPath)) {
    copyFileSync(shmPath, `${tmpDbPath}-shm`)
  }
  log(`[migrate] 检测到非空 WAL (${statSync(walPath).size} B)，已在隔离临时副本打开（源库零改动）`)
  const db = new DatabaseSync(tmpDbPath, { readOnly: true })
  return {
    db,
    walDetected: true,
    cleanup: () => {
      try { db.close() } catch { /* ignore */ }
      try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
    },
  }
}

function scanOrphans(db: DatabaseSync, version: number): OrphanDiagnostics {
  const count = (sql: string) => Number((db.prepare(sql).get() as { n?: number } | undefined)?.n ?? 0)
  const mail_messages = count(
    'SELECT COUNT(*) AS n FROM mail_messages WHERE account_id NOT IN (SELECT id FROM mail_accounts)',
  )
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
  const push_watch = version >= 12
    ? count(`SELECT COUNT(*) AS n FROM push_watch WHERE NOT (${validMonitor})`) : 0
  const incident_cursor = version >= 13
    ? count(`SELECT COUNT(*) AS n FROM incident_cursor WHERE NOT (${validMonitor})`) : 0
  const incidents = version >= 13
    ? count(`SELECT COUNT(*) AS n FROM incidents WHERE NOT ${validIncident}`) : 0
  const incidents_note_id_nullified = version >= 13
    ? count(`SELECT COUNT(*) AS n FROM incidents WHERE ${validIncident}
        AND note_id IS NOT NULL AND note_id NOT IN (SELECT id FROM notes)`) : 0
  const renewal_reminders = count(
    'SELECT COUNT(*) AS n FROM renewal_reminders WHERE asset_id NOT IN (SELECT id FROM assets)',
  )
  const notes_asset_id_nullified = count(
    'SELECT COUNT(*) AS n FROM notes WHERE asset_id IS NOT NULL AND asset_id NOT IN (SELECT id FROM assets)',
  )
  const attachments_note_id_nullified = count(
    'SELECT COUNT(*) AS n FROM attachments WHERE note_id IS NOT NULL AND note_id NOT IN (SELECT id FROM notes)',
  )
  const asset_renewals_asset_id_nullified = count(
    'SELECT COUNT(*) AS n FROM asset_renewals WHERE asset_id IS NOT NULL AND asset_id NOT IN (SELECT id FROM assets)',
  )
  const asset_renewals_note_id_nullified = count(
    'SELECT COUNT(*) AS n FROM asset_renewals WHERE note_id IS NOT NULL AND note_id NOT IN (SELECT id FROM notes)',
  )

  return {
    mail_messages,
    mail_bodies,
    mail_sync_state,
    mail_local_read,
    note_attachments,
    note_tags,
    asset_tags,
    heartbeats,
    push_watch,
    incident_cursor,
    incidents,
    incidents_note_id_nullified,
    renewal_reminders,
    notes_asset_id_nullified,
    attachments_note_id_nullified,
    asset_renewals_asset_id_nullified,
    asset_renewals_note_id_nullified,
    services_fk_nullified: 0,
    totalSkipped:
      mail_messages +
      mail_bodies +
      mail_sync_state +
      mail_local_read +
      note_attachments +
      note_tags +
      asset_tags +
      heartbeats +
      push_watch +
      incident_cursor +
      incidents +
      renewal_reminders,
    totalNullified:
      incidents_note_id_nullified +
      notes_asset_id_nullified +
      attachments_note_id_nullified +
      asset_renewals_asset_id_nullified +
      asset_renewals_note_id_nullified,
  }
}

/** 构造按 rowid 游标分页读取合法行的 SQL（规避大表一次性 .all() OOM） */
function validRowsCursorSql(table: SqliteV11Table, cols: string[]): string {
  const selectList = ['rowid AS __pg_rowid', ...cols.map((c) => `t.${c}`)].join(', ')
  switch (table) {
    case 'mail_messages':
    case 'mail_bodies':
    case 'mail_sync_state':
    case 'mail_local_read':
      return `SELECT ${selectList} FROM ${table} t
              WHERE t.rowid > ? AND t.account_id IN (SELECT id FROM mail_accounts)
              ORDER BY t.rowid ASC LIMIT ?`
    case 'note_attachments':
      return `SELECT ${selectList} FROM note_attachments t
              WHERE t.rowid > ?
                AND EXISTS (SELECT 1 FROM notes n WHERE n.id = t.note_id)
                AND EXISTS (SELECT 1 FROM attachments a WHERE a.id = t.attachment_id)
              ORDER BY t.rowid ASC LIMIT ?`
    case 'note_tags':
      return `SELECT ${selectList} FROM note_tags t
              WHERE t.rowid > ?
                AND EXISTS (SELECT 1 FROM notes n WHERE n.id = t.note_id)
                AND EXISTS (SELECT 1 FROM tags tg WHERE tg.id = t.tag_id)
              ORDER BY t.rowid ASC LIMIT ?`
    case 'asset_tags':
      return `SELECT ${selectList} FROM asset_tags t
              WHERE t.rowid > ?
                AND EXISTS (SELECT 1 FROM assets a WHERE a.id = t.asset_id)
                AND EXISTS (SELECT 1 FROM tags tg WHERE tg.id = t.tag_id)
              ORDER BY t.rowid ASC LIMIT ?`
    case 'heartbeats':
      return `SELECT ${selectList} FROM heartbeats t
              WHERE t.rowid > ? AND t.monitor_id IN (SELECT id FROM monitors)
              ORDER BY t.rowid ASC LIMIT ?`
    case 'renewal_reminders':
      return `SELECT ${selectList} FROM renewal_reminders t
              WHERE t.rowid > ? AND t.asset_id IN (SELECT id FROM assets)
              ORDER BY t.rowid ASC LIMIT ?`
    case 'notes': {
      const safeCols = cols.map((c) =>
        c === 'asset_id'
          ? 'CASE WHEN t.asset_id IN (SELECT id FROM assets) THEN t.asset_id ELSE NULL END AS asset_id'
          : `t.${c}`,
      )
      return `SELECT rowid AS __pg_rowid, ${safeCols.join(', ')} FROM notes t
              WHERE t.rowid > ? ORDER BY t.rowid ASC LIMIT ?`
    }
    case 'attachments': {
      const safeCols = cols.map((c) =>
        c === 'note_id'
          ? 'CASE WHEN t.note_id IN (SELECT id FROM notes) THEN t.note_id ELSE NULL END AS note_id'
          : `t.${c}`,
      )
      return `SELECT rowid AS __pg_rowid, ${safeCols.join(', ')} FROM attachments t
              WHERE t.rowid > ? ORDER BY t.rowid ASC LIMIT ?`
    }
    case 'asset_renewals': {
      const safeCols = cols.map((c) => {
        if (c === 'asset_id') {
          return 'CASE WHEN t.asset_id IN (SELECT id FROM assets) THEN t.asset_id ELSE NULL END AS asset_id'
        }
        if (c === 'note_id') {
          return 'CASE WHEN t.note_id IN (SELECT id FROM notes) THEN t.note_id ELSE NULL END AS note_id'
        }
        return `t.${c}`
      })
      return `SELECT rowid AS __pg_rowid, ${safeCols.join(', ')} FROM asset_renewals t
              WHERE t.rowid > ? ORDER BY t.rowid ASC LIMIT ?`
    }
    default:
      return `SELECT ${selectList} FROM ${table} t WHERE t.rowid > ? ORDER BY t.rowid ASC LIMIT ?`
  }
}

function validRowCountSql(table: SqliteV11Table): string {
  switch (table) {
    case 'mail_messages':
    case 'mail_bodies':
    case 'mail_sync_state':
    case 'mail_local_read':
      return `SELECT COUNT(*) AS n FROM ${table} WHERE account_id IN (SELECT id FROM mail_accounts)`
    case 'note_attachments':
      return `SELECT COUNT(*) AS n FROM note_attachments na
              WHERE EXISTS (SELECT 1 FROM notes n WHERE n.id = na.note_id)
                AND EXISTS (SELECT 1 FROM attachments a WHERE a.id = na.attachment_id)`
    case 'note_tags':
      return `SELECT COUNT(*) AS n FROM note_tags nt
              WHERE EXISTS (SELECT 1 FROM notes n WHERE n.id = nt.note_id)
                AND EXISTS (SELECT 1 FROM tags t WHERE t.id = nt.tag_id)`
    case 'asset_tags':
      return `SELECT COUNT(*) AS n FROM asset_tags at
              WHERE EXISTS (SELECT 1 FROM assets a WHERE a.id = at.asset_id)
                AND EXISTS (SELECT 1 FROM tags t WHERE t.id = at.tag_id)`
    case 'heartbeats':
      return 'SELECT COUNT(*) AS n FROM heartbeats WHERE monitor_id IN (SELECT id FROM monitors)'
    case 'renewal_reminders':
      return 'SELECT COUNT(*) AS n FROM renewal_reminders WHERE asset_id IN (SELECT id FROM assets)'
    default:
      return `SELECT COUNT(*) AS n FROM ${table}`
  }
}

/** 清理 services.json 中指向不存在实体的悬空 assetId / monitorId，防止 PG 23503。 */
function sanitizeServicesJsonFks(
  rawJson: string,
  validAssetIds: Set<number>,
  validMonitorIds: Set<number>,
): { sanitizedJson: string; nullifiedFks: number } {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    return { sanitizedJson: rawJson, nullifiedFks: 0 }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { sanitizedJson: rawJson, nullifiedFks: 0 }
  }
  const root = parsed as Record<string, unknown>
  let nullifiedFks = 0
  const cleanList = (list: unknown) => {
    if (!Array.isArray(list)) return
    for (const item of list) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      if (rec.assetId !== undefined && rec.assetId !== null) {
        const id = Number(rec.assetId)
        if (!Number.isSafeInteger(id) || !validAssetIds.has(id)) {
          delete rec.assetId
          nullifiedFks++
        }
      }
      if (rec.monitorId !== undefined && rec.monitorId !== null) {
        const id = Number(rec.monitorId)
        if (!Number.isSafeInteger(id) || !validMonitorIds.has(id)) {
          delete rec.monitorId
          nullifiedFks++
        }
      }
    }
  }
  cleanList(root.servers)
  cleanList(root.services)
  cleanList(root.deploys)
  return {
    sanitizedJson: JSON.stringify(root),
    nullifiedFks,
  }
}

/**
 * 离线 SQLite v10 至 v17→ PostgreSQL 17 全量迁库引擎。
 * - 严格只读打开源 SQLite（非空 WAL 自动在隔离临时副本打开）；
 * - 按 rowid 游标分批读取，在同一事务内写入，避免 193 MB 大库 OOM；
 * - 全量外键孤儿过滤与可空悬空外键置 NULL 诊断。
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

  const opened = openSqliteSafely(opts.sqlitePath, log)
  const sqlite = opened.db
  if (opened.walDetected) {
    warnings.push('源 SQLite 存在非空 WAL 文件，已通过隔离临时副本安全读取全部未 checkpoint 帧')
  }

  try {
    const verRow = sqlite.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
    const userVersion = Number(verRow?.user_version ?? 0)
    if (userVersion < 10) {
      throw new Error(`源 SQLite schema user_version=${userVersion} 过旧，至少需要 v10（推荐 v11）`)
    }
    if (userVersion === 10) {
      warnings.push('源 SQLite user_version=10（兼容模式）；建议先升级到 v11 以获得完整字段语义')
    }

    const orphans = scanOrphans(sqlite, userVersion)
    if (orphans.totalSkipped > 0) {
      warnings.push(`检测到 ${orphans.totalSkipped} 条外键孤儿行，迁入时将安全跳过`)
    }
    if (orphans.totalNullified > 0) {
      warnings.push(`检测到 ${orphans.totalNullified} 处悬空可空外键，迁入时将安全置 NULL`)
    }

    const tableCounts: Record<string, number> = {}
    for (const table of MIGRATION_TOPOLOGICAL_ORDER) {
      const r = sqlite.prepare(validRowCountSql(table)).get() as { n?: number } | undefined
      tableCounts[table] = Number(r?.n ?? 0)
    }

    const extra = additionalTables.filter(t => userVersion >= t.version)
    for (const { table, filter } of extra) {
      tableCounts[table] = Number(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${filter}`).get()?.n)
    }

    if (opts.dryRun) {
      log(`[dry-run] user_version=${userVersion}, tables=${Object.keys(tableCounts).length}, orphans=${orphans.totalSkipped}, nullified=${orphans.totalNullified}`)
      return {
        dryRun: true,
        userVersion,
        walDetected: opened.walDetected,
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

    // DDL 由迁移器独立管理。数据清空、各批次导入与配置仓储共享一个工作单元。
    return await uow.withTransaction(async tx => {
      if (opts.truncateTarget) {
        log('[migrate] 按级联清空目标 PG 业务表...')
        await tx.query(`TRUNCATE TABLE ${ALL_TRUNCATE_TABLES.join(', ')} CASCADE`)
      } else {
        for (const table of [...MIGRATION_TOPOLOGICAL_ORDER, ...additionalTables.map(t => t.table)]) {
          if (table === 'event_publish_state') continue
          const res = await tx.query<{ n: string | number }>(`SELECT COUNT(*) AS n FROM ${table}`)
          const count = Number(res.rows[0]?.n ?? 0)
          if (count > 0) {
            throw new Error(
              `目标 PG 表 ${table} 非空（${count} 行）。请使用空库，或显式传入 truncateTarget=true 清空后迁入`,
            )
          }
        }
      }

      // 游标分页拓扑迁入 21 张核心业务表
      let strippedNulFields = 0
      for (const table of MIGRATION_TOPOLOGICAL_ORDER) {
        const colTypes: Record<string, CanonicalColumnType> = { ...TABLE_COLUMN_TYPES[table] }
        if (table === 'notes' && userVersion >= 15) colTypes.version = 'int'
        if (table === 'notes' && userVersion >= 27) colTypes.scope = 'text'
        if (table === 'assets' && userVersion >= 20) colTypes.deadline_revision = 'int'
        const baseCols = Object.keys(colTypes)
        const insertCols = table === 'attachments' ? [...baseCols, 'state'] : baseCols
        const cursorStmt = sqlite.prepare(validRowsCursorSql(table, baseCols))

        let lastRowid = 0
        let insertedTotal = 0
        for (;;) {
          const slice = cursorStmt.all(lastRowid, batchSize) as Array<Record<string, unknown>>
          if (slice.length === 0) break
          lastRowid = Number(slice[slice.length - 1]!.__pg_rowid)

          const placeholders: string[] = []
          const params: unknown[] = []
          let pIdx = 1

          for (const row of slice) {
            const rowPlaceholders: string[] = []
            for (const col of baseCols) {
              rowPlaceholders.push(`$${pIdx++}`)
              params.push(toPgValue(table, col, row[col], colTypes[col], () => {
                strippedNulFields += 1
              }))
            }
            if (table === 'attachments') {
              rowPlaceholders.push(`$${pIdx++}`)
              params.push('ready')
            }
            placeholders.push(`(${rowPlaceholders.join(', ')})`)
          }

          const sql = `INSERT INTO ${table} (${insertCols.join(', ')}) VALUES ${placeholders.join(', ')}`
          await tx.query(sql, params)
          insertedTotal += slice.length
          if (slice.length < batchSize) break
        }
        tableCounts[table] = insertedTotal
        log(`[migrate] ${table}: ${insertedTotal} 行`)
      }

      for (const { table, columns: base, filter } of extra) {
        const columns = table === 'agent_audit' && userVersion >= 16 ? base + ', deduplicated' +
          (userVersion >= 17 ? ', task_status, task_result_note_id' : '')
          : table === 'tasks' ? base + (userVersion >= 19 ? ', deadline_revision' : '') + (userVersion >= 25 ? ', queue_enabled, queue_policy, queue_max_attempts, queue_lease_ttl_s, queue_fencing_epoch, queue_state, queue_auto_retry' : '')
            : table === 'agent_tokens' && userVersion >= 19 ? base + ', authz_version'
              : base
        if (table === 'event_publish_state') {
          const stateRow = sqlite.prepare(`SELECT ${columns} FROM event_publish_state WHERE id = 1`).get() as Record<string, unknown> | undefined
          if (stateRow) {
            await tx.query(
              `INSERT INTO event_publish_state(id, last_seq, retention_floor_seq) VALUES ($1, $2, $3)
               ON CONFLICT (id) DO UPDATE SET last_seq = EXCLUDED.last_seq, retention_floor_seq = EXCLUDED.retention_floor_seq`,
              [stateRow.id, stateRow.last_seq, stateRow.retention_floor_seq],
            )
          }
          continue
        }
        const fields = columns.split(', ')
        const select = fields.map(field => field === 'note_id'
          ? 'CASE WHEN note_id IN (SELECT id FROM notes) THEN note_id END AS note_id'
          : field)
        const query = sqlite.prepare(`SELECT rowid AS cursor_id, ${select.join(', ')} FROM ${table}
          WHERE rowid > ? AND ${filter} ORDER BY rowid LIMIT ?`)
        let cursor = 0
        for (;;) {
          const rows = query.all(cursor, batchSize)
          if (!rows.length) break
          const params: unknown[] = []
          const values = rows.map(row => '(' + fields.map(field => {
            const val = row[field]
            if (table === 'event_subscriptions' && field === 'active') return '$' + params.push(Boolean(val))
            if (table === 'backup_runs' && field === 'event_emitted') return '$' + params.push(Boolean(val))
            if (table === 'host_alert_rules' && field === 'enabled') return '$' + params.push(Boolean(val))
            if (table === 'event_webhook_subscriptions' && (field === 'enabled' || field === 'include_resource_ref')) return '$' + params.push(Boolean(val))
            if (table === 'event_webhook_deliveries' && field === 'is_replay') return '$' + params.push(Boolean(val))
            return '$' + params.push(val)
          }).join(',') + ')')
          await tx.query(`INSERT INTO ${table} (${columns}) VALUES ${values.join(',')}`, params)
          cursor = Number(rows.at(-1)!.cursor_id)
        }
      }
      if (userVersion < 13) {
        await tx.query(`INSERT INTO incident_cursor(monitor_id, heartbeat_id)
          SELECT monitor_id, MAX(id) FROM heartbeats GROUP BY monitor_id`)
      }
      if (userVersion < 19) {
        await tx.query(`INSERT INTO event_publish_state (id, last_seq, retention_floor_seq)
          VALUES (1, 0, 0) ON CONFLICT (id) DO NOTHING`)
      }

      // 决策 A：services.json 关系化入库（自动将悬空 assetId / monitorId 置 NULL）
      let servicesImported = false
      let servicesDiagnostics: ServicesMigrationDiagnostics | undefined
      const servicesPath = join(opts.dataDir, 'services.json')
      if (existsSync(servicesPath)) {
        const rawServices = readFileSync(servicesPath, 'utf8')
        const assetIdRes = await tx.query<{ id: string | number }>('SELECT id FROM assets')
        const monitorIdRes = await tx.query<{ id: string | number }>('SELECT id FROM monitors')
        const validAssetIds = new Set(assetIdRes.rows.map((r) => Number(r.id)))
        const validMonitorIds = new Set(monitorIdRes.rows.map((r) => Number(r.id)))
        const { sanitizedJson, nullifiedFks } = sanitizeServicesJsonFks(
          rawServices,
          validAssetIds,
          validMonitorIds,
        )
        orphans.services_fk_nullified = nullifiedFks
        orphans.totalNullified += nullifiedFks
        if (nullifiedFks > 0) {
          warnings.push(`services.json 检测到 ${nullifiedFks} 处悬空 assetId/monitorId，已安全置 NULL`)
        }

        const servicesRepo = new PgServicesRepository(uow, uow)
        const res = await servicesRepo.importLedgerJson(sanitizedJson, {
          source: 'import',
          note: 'sqlite-to-pg-migration',
        })
        servicesImported = true
        servicesDiagnostics = {
          keptServers: res.diagnostics.keptServers,
          keptServices: res.diagnostics.keptServices,
          keptDeploys: res.diagnostics.keptDeploys,
          nullifiedFks,
          warnings: [...res.diagnostics.warnings],
        }
        log(
          `[migrate] services.json 已关系化入库: servers=${servicesDiagnostics.keptServers}, services=${servicesDiagnostics.keptServices}, deploys=${servicesDiagnostics.keptDeploys}, nullifiedFks=${nullifiedFks}`,
        )
      }

      // 决策 A：metrics.json 关系化入库（host_configs + settings['metrics.base']）
      let metricsImported = false
      let metricsHostsCount: number | undefined
      const metricsPath = join(opts.dataDir, 'metrics.json')
      if (existsSync(metricsPath)) {
        const rawMetrics = readFileSync(metricsPath, 'utf8')
        const hostsConfigRepo = new PgHostsConfigRepository(
          uow,
          uow,
          opts.secretKey ? () => opts.secretKey! : undefined,
        )
        const importedCfg = await hostsConfigRepo.importMetricsConfigJson(rawMetrics)
        metricsImported = true
        metricsHostsCount = importedCfg.hosts.length
        log(`[migrate] metrics.json 已关系化入库: hosts=${metricsHostsCount}`)
      }

      // 动态校准全部 40 张 IDENTITY 表序列（兼容自定义 search_path schema 与默认 public）
      const sequencesCalibrated: string[] = []
      for (const tbl of PG_IDENTITY_TABLES) {
        // 保留已删除资源的序列上界，避免迁库后复用授权或上传回执指向的 ID。
        const preserveSeq =
          (userVersion >= 15 && (tbl === 'notes' || tbl === 'attachments' || tbl === 'inbox_items' || tbl === 'tasks' || tbl === 'task_activities')) ||
          (userVersion >= 18 && (tbl === 'projects' || tbl === 'project_links' || tbl === 'task_progress_notes' || tbl === 'agent_proposals')) ||
          (userVersion >= 19 && (tbl === 'domain_events' || tbl === 'event_task_links' || tbl === 'event_subscriptions')) ||
          (userVersion >= 20 && (tbl === 'backup_runs' || tbl === 'host_alert_rules' || tbl === 'host_alert_episodes' || tbl === 'event_webhook_subscriptions' || tbl === 'event_webhook_deliveries')) ||
          (userVersion >= 21 && (tbl === 'resource_relations' || tbl === 'assets' || tbl === 'monitors')) ||
          (userVersion >= 22 && (tbl === 'inbox_attachments' || tbl === 'inbox_enrichments')) ||
          (userVersion >= 23 && (tbl === 'automation_rules' || tbl === 'automation_runs')) ||
          (userVersion >= 24 && (tbl === 'saved_views' || tbl === 'dashboard_widgets')) ||
          (userVersion >= 25 && tbl === 'queue_attempts') ||
          (userVersion >= 26 && tbl === 'inbox_upload_intents')
        const floor = preserveSeq
          ? sqlite.prepare('SELECT CAST(seq AS TEXT) AS n FROM sqlite_sequence WHERE name=?').get(tbl)?.n ?? '0'
          : '0'
        await tx.query(
          `SELECT setval(
             pg_get_serial_sequence(current_schema() || '.' || $1, 'id'),
             GREATEST(COALESCE((SELECT MAX(id) FROM ${tbl}), 0), 1, $2::bigint),
             ($2::bigint > 0 OR EXISTS (SELECT 1 FROM ${tbl}))
           )`,
          [tbl, floor],
        )
        sequencesCalibrated.push(tbl)
      }
      log(`[migrate] 已校准 ${sequencesCalibrated.length} 张 IDENTITY 表序列`)

      if (strippedNulFields > 0) {
        warnings.push(`已清理 ${strippedNulFields} 个字段中的 UTF-8 非法 NUL 字节 (0x00)（PG17 禁止 UTF-8 0x00）`)
      }

      return {
        dryRun: false,
        userVersion,
        walDetected: opened.walDetected,
        warnings,
        orphans,
        tableCounts,
        sequencesCalibrated,
        servicesImported,
        servicesDiagnostics,
        metricsImported,
        metricsHostsCount,
        strippedNulFields,
      }
    })
  } finally {
    opened.cleanup()
  }
}
