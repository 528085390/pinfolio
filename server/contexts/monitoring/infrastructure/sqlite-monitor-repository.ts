import { pendingMonitors, pendingBeats, projectIncidents } from './incident-statements.js'
import { publishEventInSqliteTx } from '../../events/infrastructure/event-store.js'
import type { IncidentBeat, WatchChange } from '../domain/incident.js'
import { MONITORS_WITH_WATCH, watchRow } from './watch-row.js'
import type { DatabaseSync } from 'node:sqlite'
import { CORE_SCHEMA } from '../../../schema/core.js'
import { INCIDENT_SCHEMA } from '../../../schema/incidents.js'
import { MONITOR_SCHEMA, PUSH_WATCH_SCHEMA } from '../../../schema/monitor.js'
import { encryptText, isEncrypted } from '../../../secrets/crypto.js'
import { generatePushToken, hashPushToken, matchPushToken } from '../domain/push.js'
import type { MonitorRepository } from '../domain/repositories.js'
import type { HeartbeatRow, MonitorRow } from '../domain/types.js'

function sealIfNeeded(val: string | null | undefined, key?: Buffer): string | null {
  if (val === null || val === undefined) return null
  const s = String(val)
  if (!s || !key || isEncrypted(s)) return s
  return encryptText(s, key)
}

export function initMonitorTables(db: DatabaseSync): void {
  db.exec(MONITOR_SCHEMA)
  db.exec(PUSH_WATCH_SCHEMA)
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='incident_cursor'").get()) {
    // 独立使用观测仓储时也必须有 note_id 的外键目标。
    db.exec(CORE_SCHEMA)
    db.exec(INCIDENT_SCHEMA)
  }
}

function withWatch(row: Record<string, unknown>): MonitorRow {
  return Object.assign(row, { watch: watchRow(row) }) as unknown as MonitorRow
}

export class MonitorStore implements MonitorRepository {
  constructor(private db: DatabaseSync, private secretKey?: Buffer) {}

  /** 绑定主密钥（应用启动加载 secret.key 后调用；纯内存单测可不传） */
  setSecretKey(key: Buffer): void {
    this.secretKey = key
  }

  getAllMonitors(activeOnly = false): MonitorRow[] {
    const sql = MONITORS_WITH_WATCH + (activeOnly ? ' WHERE m.active' : '') + ' ORDER BY m.id ASC'
    return this.db.prepare(sql).all().map(withWatch)
  }

  getMonitors(activeOnly = false): MonitorRow[] {
    return this.getAllMonitors(activeOnly)
  }

  getMonitorById(id: number): MonitorRow | null {
    const row = this.db.prepare(MONITORS_WITH_WATCH + ' WHERE m.id = ?').get(id)
    return row ? withWatch(row) : null
  }

  /**
   * 只按独立 Push 令牌查（数字编号兼容已关闭，恒定时间比对，拒绝 sha256: 明文冒充）。
   */
  getMonitorByPushToken(token: string): MonitorRow | null {
    if (!token || token.length > 256 || /^sha256:/i.test(token)) return null
    const rows = this.db
      .prepare("SELECT * FROM monitors WHERE type = 'push' AND push_token IS NOT NULL")
      .all() as unknown as MonitorRow[]
    for (const row of rows) {
      if (matchPushToken(token, String(row.push_token))) return row
    }
    return null
  }

  /** 兼容旧方法名：不再接受数字编号 fallback */
  getMonitorByPushTokenOrId(token: string): MonitorRow | null {
    return this.getMonitorByPushToken(token)
  }

  /** 轮换某个 Push 项的令牌：明文只返回一次，库里只存 sha256 哈希 */
  rotatePushToken(id: number): string | null {
    const monitor = this.getMonitorById(id)
    if (!monitor || monitor.type !== 'push') return null
    const token = generatePushToken()
    this.updateMonitor(id, { push_token: hashPushToken(token) })
    return token
  }

  getMonitorsByGroup(groupName: string): MonitorRow[] {
    return this.db
      .prepare('SELECT * FROM monitors WHERE group_name = ? ORDER BY id ASC')
      .all(groupName) as unknown as MonitorRow[]
  }

  private atomic<T>(fn: () => T): T {
    // 顶层在任何读取前取得写锁，已有事务内使用保存点。
    const nested = this.db.isTransaction
    this.db.exec(nested ? 'SAVEPOINT push_write' : 'BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec(nested ? 'RELEASE push_write' : 'COMMIT')
      return result
    } catch (err) {
      this.db.exec(nested ? 'ROLLBACK TO push_write; RELEASE push_write' : 'ROLLBACK')
      throw err
    }
  }

  createStandalone(row: MonitorRow, graceS: number | null) {
    return this.atomic(() => {
      const names = this.db.prepare('SELECT name FROM monitors').all()
      if (names.some(m => String(m.name).trim() === row.name)) return null
      const { id: _, created_at, updated_at, ...fields } = row
      const id = this.insertMonitor(fields)
      if (graceS !== null) this.writeWatch(id, graceS)
      return (this.getMonitorById(id))!
    })
  }

  private project(id: number, change?: WatchChange) {
    const row = this.db.prepare(`SELECT m.name, m.active, w.missing_since FROM monitors m
      LEFT JOIN push_watch w ON m.id = w.monitor_id WHERE m.id = ?`).get(id)
    if (!row) return
    const beats = this.db.prepare(pendingBeats).all(id, id) as unknown as IncidentBeat[]
    const hasEvents = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='domain_events'").get())
    const exec = (sql: string, args: Array<string | number | boolean | null>) =>
      this.db.prepare(sql).all(...args.map(v => typeof v === 'boolean' ? Number(v) : v)) as Array<Record<string, unknown>>
    const monitorName = String(row.name ?? '')
    for (const [sql, args] of projectIncidents(id, !!row.active, beats, row.missing_since as string | null, change)) {
      if (hasEvents && sql.startsWith('INSERT INTO incidents')) {
        const rows = this.db.prepare(sql + ' RETURNING id, kind, opened_at, occurrences').all(...args) as Array<Record<string, unknown>>
        for (const inc of rows) {
          if (Number(inc.occurrences) === 1) {
            const incidentId = Number(inc.id)
            publishEventInSqliteTx(exec, {
              type: 'monitor.incident.opened',
              source: 'monitor',
              sourceKey: `monitor:incident:${incidentId}:opened`,
              resourceKind: 'monitor',
              resourceId: String(id),
              occurredAt: String(inc.opened_at),
              severity: inc.kind === 'missing' ? 'warning' : 'critical',
              summary: `Monitor incident opened: ${monitorName || `#${id}`} (${String(inc.kind)})`,
              payload: { incidentId, monitorId: id, monitorName, kind: String(inc.kind) },
            })
          }
        }
      } else if (hasEvents && sql.startsWith('UPDATE incidents SET ended_at')) {
        const rows = this.db.prepare(sql + ' RETURNING id, kind, opened_at, ended_at, end_reason').all(...args) as Array<Record<string, unknown>>
        for (const inc of rows) {
          const incidentId = Number(inc.id)
          publishEventInSqliteTx(exec, {
            type: 'monitor.incident.closed',
            source: 'monitor',
            sourceKey: `monitor:incident:${incidentId}:closed`,
            resourceKind: 'monitor',
            resourceId: String(id),
            occurredAt: String(inc.ended_at),
            severity: 'info',
            summary: `Monitor incident closed: ${monitorName || `#${id}`} (${String(inc.end_reason ?? 'recovered')})`,
            payload: { incidentId, monitorId: id, monitorName, kind: String(inc.kind), endReason: String(inc.end_reason ?? 'recovered') },
          })
        }
      } else {
        this.db.prepare(sql).run(...args)
      }
    }
  }

  projectBeat(id: number) {
    this.atomic(() => this.project(id))
  }

  reconcileIncidents() {
    for (const row of this.db.prepare(pendingMonitors).all()) this.projectBeat(Number(row.id))
  }

  configureWatch(id: number, graceS: number | null) {
    this.atomic(() => {
      this.project(id, 'reconfigured')
      this.writeWatch(id, graceS)
    })
  }

  private writeWatch(id: number, graceS: number | null) {
    if (graceS === null) {
      this.db.prepare('DELETE FROM push_watch WHERE monitor_id = ?').run(id)
      return
    }
    this.db.prepare(`INSERT INTO push_watch(monitor_id, grace_s, armed_at) VALUES (?,?,?)
      ON CONFLICT (monitor_id) DO UPDATE SET grace_s = excluded.grace_s, armed_at = excluded.armed_at,
        last_received_at = NULL, missing_since = NULL, notified_at = NULL`).run(id, graceS, new Date().toISOString())
  }

  setActive(id: number, active: boolean) {
    this.atomic(() => {
      this.project(id, active ? 'reconfigured' : 'paused')
      this.updateMonitor(id, { active: Number(active) })
      this.db.prepare(`UPDATE push_watch SET armed_at = ?, last_received_at = NULL,
        missing_since = NULL, notified_at = NULL WHERE monitor_id = ?`).run(new Date().toISOString(), id)
    })
  }

  receivePush(beat: Omit<HeartbeatRow, 'id'>, token: string) {
    return this.atomic(() => {
      const m = this.getMonitorById(beat.monitor_id)
      if (!m?.active || m.type !== 'push' || !m.push_token || !matchPushToken(token, m.push_token)) return null
      this.project(m.id, 'reported')
      const id = this.recordHeartbeat(beat)
      this.db.prepare(`UPDATE push_watch SET last_received_at = ?,
        missing_since = NULL, notified_at = NULL WHERE monitor_id = ?`).run(new Date().toISOString(), m.id)
      return id
    })
  }

  scanMissing() {
    const now = new Date().toISOString()
    return this.db.prepare(`UPDATE push_watch AS w SET missing_since = ?, notified_at = ?
      FROM monitors AS m WHERE m.id = w.monitor_id AND m.active AND m.type = 'push'
      AND w.missing_since IS NULL
      AND unixepoch(?, 'subsec') > unixepoch(max(w.armed_at, coalesce(w.last_received_at, w.armed_at)), 'subsec')
        + m.interval + w.grace_s RETURNING monitor_id`).all(now, now, now).length
  }

  insertMonitor(m: Partial<MonitorRow>): number {
    const now = new Date().toISOString()
    const name = m.name ?? ''
    const type = m.type ?? 'http'
    const group_name = m.group_name ?? ''
    const active = m.active !== undefined ? Number(m.active) : 1
    const interval = m.interval !== undefined ? Number(m.interval) : 60
    const timeout = m.timeout !== undefined ? Number(m.timeout) : 20
    const maxretries = m.maxretries !== undefined ? Number(m.maxretries) : 1
    const rawRetry = m.retry_interval !== undefined ? Number(m.retry_interval) : 5
    const retry_interval = Number.isFinite(rawRetry) && rawRetry > 0 ? Math.min(3600, Math.max(1, Math.round(rawRetry))) : 5
    const show_msg = m.show_msg ? 1 : 0
    const url = m.url ?? null
    const keyword = m.keyword ?? null
    const invert_keyword = m.invert_keyword ? 1 : 0
    const accepted_statuscodes = m.accepted_statuscodes ?? '200-299'
    const hostname = m.hostname ?? null
    const port = m.port !== undefined && m.port !== null ? Number(m.port) : null
    const ssh_username = m.ssh_username ?? null
    const ssh_password = sealIfNeeded(m.ssh_password, this.secretKey)
    const ssh_private_key = sealIfNeeded(m.ssh_private_key, this.secretKey)
    const ssh_passphrase = sealIfNeeded(m.ssh_passphrase, this.secretKey)
    const ssh_auth_method = m.ssh_auth_method ?? (ssh_password ? 'password' : 'privateKey')
    const ssh_command = m.ssh_command ?? null
    const push_token = m.push_token ?? null
    const outbound_mode = m.outbound_mode ?? null
    const policy_json = m.policy_json ?? null
    const description = m.description ?? ''
    const created_at = m.created_at ?? now
    const updated_at = m.updated_at ?? now

    if (m.id !== undefined && m.id !== null) {
      this.db
        .prepare(
          `INSERT INTO monitors (
            id, name, type, group_name, active, interval, timeout, maxretries,
            retry_interval, show_msg,
            url, keyword, invert_keyword, accepted_statuscodes, hostname, port,
            ssh_username, ssh_password, ssh_private_key, ssh_passphrase,
            ssh_auth_method, ssh_command, push_token, outbound_mode,
            policy_json, description, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          Number(m.id),
          name,
          type,
          group_name,
          active,
          interval,
          timeout,
          maxretries,
          retry_interval,
          show_msg,
          url,
          keyword,
          invert_keyword,
          accepted_statuscodes,
          hostname,
          port,
          ssh_username,
          ssh_password,
          ssh_private_key,
          ssh_passphrase,
          ssh_auth_method,
          ssh_command,
          push_token,
          outbound_mode,
          policy_json,
          description,
          created_at,
          updated_at
        )
      return Number(m.id)
    }

    const res = this.db
      .prepare(
        `INSERT INTO monitors (
          name, type, group_name, active, interval, timeout, maxretries,
          retry_interval, show_msg,
          url, keyword, invert_keyword, accepted_statuscodes, hostname, port,
          ssh_username, ssh_password, ssh_private_key, ssh_passphrase,
          ssh_auth_method, ssh_command, push_token, outbound_mode,
          policy_json, description, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        name,
        type,
        group_name,
        active,
        interval,
        timeout,
        maxretries,
        retry_interval,
        show_msg,
        url,
        keyword,
        invert_keyword,
        accepted_statuscodes,
        hostname,
        port,
        ssh_username,
        ssh_password,
        ssh_private_key,
        ssh_passphrase,
        ssh_auth_method,
        ssh_command,
        push_token,
        outbound_mode,
        policy_json,
        description,
        created_at,
        updated_at
      )

    return Number(res.lastInsertRowid)
  }

  updateMonitor(id: number, patch: Partial<MonitorRow>): boolean {
    const fields: string[] = []
    const values: (string | number | null)[] = []

    const validKeys: (keyof MonitorRow)[] = [
      'name',
      'type',
      'group_name',
      'active',
      'interval',
      'timeout',
      'maxretries',
      'retry_interval',
      'show_msg',
      'url',
      'keyword',
      'invert_keyword',
      'accepted_statuscodes',
      'hostname',
      'port',
      'ssh_username',
      'ssh_password',
      'ssh_private_key',
      'ssh_passphrase',
      'ssh_auth_method',
      'ssh_command',
      'push_token',
      'outbound_mode',
      'policy_json',
      'description',
    ]

    for (const key of validKeys) {
      if (key in patch && patch[key] !== undefined) {
        fields.push(`${key} = ?`)
        if (key === 'ssh_password' || key === 'ssh_private_key' || key === 'ssh_passphrase') {
          values.push(sealIfNeeded(patch[key] as string | null, this.secretKey))
        } else {
          values.push(patch[key] as string | number | null)
        }
      }
    }

    fields.push('updated_at = ?')
    values.push(patch.updated_at ?? new Date().toISOString())

    values.push(id)
    const sql = `UPDATE monitors SET ${fields.join(', ')} WHERE id = ?`
    const res = this.db.prepare(sql).run(...values)
    return Number(res.changes) > 0
  }

  deleteMonitor(id: number): boolean {
    return this.atomic(() => {
      this.project(id, 'deleted')
      return this.db.prepare('DELETE FROM monitors WHERE id = ?').run(id).changes > 0
    })
  }

  deleteMonitorsByGroup(groupName: string): number {
    return this.atomic(() => {
      for (const m of this.getMonitorsByGroup(groupName)) this.project(m.id, 'deleted')
      return Number(this.db.prepare('DELETE FROM monitors WHERE group_name = ?').run(groupName).changes)
    })
  }

  recordHeartbeat(beat: Omit<HeartbeatRow, 'id'>): number {
    const time = beat.time ?? new Date().toISOString()
    const msg = beat.msg ?? ''
    const duration = beat.duration ?? 0
    const down_count = beat.down_count ?? 0
    const ping = beat.ping !== undefined ? beat.ping : null
    const outbound_mode = beat.outbound_mode ?? null
    const outbound_result = beat.outbound_result ?? null
    const outbound_version = beat.outbound_version ?? null

    const res = this.db
      .prepare(
        `INSERT INTO heartbeats (monitor_id, status, ping, msg, time, duration, down_count, outbound_mode, outbound_result, outbound_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(beat.monitor_id, beat.status, ping, msg, time, duration, down_count, outbound_mode, outbound_result, outbound_version)
    return Number(res.lastInsertRowid)
  }

  getRecentHeartbeats(monitorId: number, limit = 100): HeartbeatRow[] {
    return this.db
      .prepare(
        `SELECT * FROM heartbeats WHERE monitor_id = ? ORDER BY time DESC, id DESC LIMIT ?`
      )
      .all(monitorId, limit) as unknown as HeartbeatRow[]
  }

  getLatestHeartbeat(monitorId: number): HeartbeatRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM heartbeats WHERE monitor_id = ? ORDER BY time DESC, id DESC LIMIT 1`
      )
      .get(monitorId)
    return row ? (row as unknown as HeartbeatRow) : null
  }

  /**
   * 批量读取最新一条心跳（复用单条 prepared 语句走 idx_heartbeats_monitor_time 索引下推 LIMIT 1）。
   */
  getLatestHeartbeats(monitorIds?: number[]): Map<number, HeartbeatRow> {
    const out = new Map<number, HeartbeatRow>()
    let ids: number[]
    if (monitorIds !== undefined) {
      if (monitorIds.length === 0) return out
      ids = [...new Set(monitorIds)]
    } else {
      const mRows = this.db
        .prepare('SELECT id FROM monitors ORDER BY id ASC')
        .all() as Array<{ id: number }>
      if (mRows.length === 0) return out
      ids = mRows.map((r) => r.id)
    }

    const stmt = this.db.prepare(
      `SELECT * FROM heartbeats WHERE monitor_id = ? ORDER BY time DESC, id DESC LIMIT 1`
    )
    for (const id of ids) {
      const row = stmt.get(id)
      if (row) out.set(id, row as unknown as HeartbeatRow)
    }
    return out
  }

  /**
   * 批量读取最近 limit 条心跳（按时间倒序，索引下推 LIMIT）。
   */
  getRecentHeartbeatsBatch(monitorIds: number[], limit = 100): Map<number, HeartbeatRow[]> {
    const out = new Map<number, HeartbeatRow[]>()
    if (monitorIds.length === 0 || limit <= 0) return out

    const unique = [...new Set(monitorIds)]
    const stmt = this.db.prepare(
      `SELECT * FROM heartbeats WHERE monitor_id = ? ORDER BY time DESC, id DESC LIMIT ?`
    )
    for (const id of unique) {
      const rows = stmt.all(id, limit) as unknown as HeartbeatRow[]
      out.set(id, rows)
    }
    return out
  }

  /**
   * 汇总 cutoffIso 之后各观测项的样本成功率（排除维护 status=3）。
   */
  getUptime24h(cutoffIso: string): Map<number, { total: number; up: number; pct: number }> {
    const out = new Map<number, { total: number; up: number; pct: number }>()
    const rows = this.db
      .prepare(
        `SELECT monitor_id,
                COUNT(*) AS total,
                SUM(CASE WHEN status = 1 THEN 1 ELSE 0 END) AS up_count
         FROM heartbeats
         WHERE time >= ? AND status IN (0, 1, 2)
         GROUP BY monitor_id`
      )
      .all(cutoffIso) as Array<{ monitor_id: number; total: number; up_count: number }>

    for (const r of rows) {
      if (r.total > 0) {
        out.set(r.monitor_id, {
          total: r.total,
          up: r.up_count,
          pct: r.up_count / r.total,
        })
      }
    }
    return out
  }

  pruneHeartbeats(keepDays = 7): number {
    const cutoff = new Date(Date.now() - keepDays * 86400 * 1000).toISOString()
    const res = this.db.prepare('DELETE FROM heartbeats WHERE time < ?').run(cutoff)
    return Number(res.changes)
  }
}
