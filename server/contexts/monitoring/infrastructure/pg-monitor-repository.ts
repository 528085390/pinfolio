import { pendingMonitors, pendingBeats, projectIncidents, pgParams } from './incident-statements.js'
import { publishEventInPgTx } from '../../events/infrastructure/event-store.js'
import type { IncidentBeat, WatchChange } from '../domain/incident.js'
import { MONITORS_WITH_WATCH, watchRow } from './watch-row.js'
import { encryptText, isEncrypted } from '../../../secrets/crypto.js'
import type { QueryExecutor, UnitOfWork } from '../../../shared/domain/unit-of-work.js'
import { generatePushToken, hashPushToken, matchPushToken } from '../domain/push.js'
import type { MonitorBackupPort, MonitorRepository } from '../domain/repositories.js'
import type { HeartbeatRow, MonitorRow, MonitorType, OutboundMode } from '../domain/types.js'

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString()
  return String(value ?? '')
}

function sealIfNeeded(val: string | null | undefined, key?: Buffer): string | null {
  if (val === null || val === undefined) return null
  const s = String(val)
  if (!s || !key || isEncrypted(s)) return s
  return encryptText(s, key)
}

function parsePolicyJson(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return value
  return JSON.stringify(value)
}

function mapMonitorRow(row: any): MonitorRow {
  return {
    watch: watchRow(row),
    id: Number(row.id),
    name: String(row.name ?? ''),
    type: String(row.type ?? 'http') as MonitorType,
    group_name: String(row.group_name ?? ''),
    active: row.active ? 1 : 0,
    interval: Number(row.interval),
    timeout: Number(row.timeout),
    maxretries: Number(row.maxretries),
    retry_interval: row.retry_interval !== null && row.retry_interval !== undefined ? Number(row.retry_interval) : 5,
    show_msg: row.show_msg ? 1 : 0,
    url: row.url === null || row.url === undefined ? null : String(row.url),
    keyword: row.keyword === null || row.keyword === undefined ? null : String(row.keyword),
    invert_keyword: row.invert_keyword ? 1 : 0,
    accepted_statuscodes: String(row.accepted_statuscodes ?? '200-299'),
    hostname: row.hostname === null || row.hostname === undefined ? null : String(row.hostname),
    port: row.port === null || row.port === undefined ? null : Number(row.port),
    ssh_username: row.ssh_username === null || row.ssh_username === undefined ? null : String(row.ssh_username),
    ssh_password: row.ssh_password === null || row.ssh_password === undefined ? null : String(row.ssh_password),
    ssh_private_key: row.ssh_private_key === null || row.ssh_private_key === undefined ? null : String(row.ssh_private_key),
    ssh_passphrase: row.ssh_passphrase === null || row.ssh_passphrase === undefined ? null : String(row.ssh_passphrase),
    ssh_auth_method: row.ssh_auth_method === null || row.ssh_auth_method === undefined ? null : String(row.ssh_auth_method),
    ssh_command: row.ssh_command === null || row.ssh_command === undefined ? null : String(row.ssh_command),
    push_token: row.push_token === null || row.push_token === undefined ? null : String(row.push_token),
    outbound_mode: (row.outbound_mode ?? null) as OutboundMode,
    policy_json: parsePolicyJson(row.policy_json),
    description: String(row.description ?? ''),
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
  }
}

function mapHeartbeatRow(row: any): HeartbeatRow {
  return {
    id: Number(row.id),
    monitor_id: Number(row.monitor_id),
    status: Number(row.status),
    ping: row.ping === null || row.ping === undefined ? null : Number(row.ping),
    msg: String(row.msg ?? ''),
    time: toIso(row.time),
    duration: Number(row.duration ?? 0),
    down_count: Number(row.down_count ?? 0),
    outbound_mode: row.outbound_mode ?? null,
    outbound_result: row.outbound_result ?? null,
    outbound_version: row.outbound_version ?? null,
  }
}

function normalizePolicyParam(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return null
    try {
      return JSON.stringify(JSON.parse(trimmed))
    } catch {
      return JSON.stringify(trimmed)
    }
  }
  return JSON.stringify(value)
}

function clampRetryInterval(raw: unknown): number {
  const n = raw !== undefined && raw !== null ? Number(raw) : 5
  return Number.isFinite(n) && n > 0 ? Math.min(3600, Math.max(1, Math.round(n))) : 5
}

/**
 * PostgreSQL 17 观测仓储适配器。
 * - 所有 SQL 参数化，事务内查询统一经注入的 QueryExecutor 执行；
 * - getLatestHeartbeats 使用 CROSS JOIN LATERAL 命中 idx_heartbeats_monitor_time_id 索引早停；
 * - getRecentHeartbeatsBatch 使用单条 CROSS JOIN LATERAL 命中 idx_heartbeats_monitor_time_id 索引早停；
 * - deleteMonitor 依赖 ON DELETE CASCADE 原子清理心跳，不再触发 SQLite VACUUM INTO。
 */
export class PgMonitorRepository implements MonitorRepository {
  constructor(
    private readonly db: QueryExecutor,
    private readonly uow: UnitOfWork,
    private secretKey?: Buffer,
  ) {}

  setSecretKey(key: Buffer): void {
    this.secretKey = key
  }

  async getAllMonitors(activeOnly = false): Promise<MonitorRow[]> {
    const sql = MONITORS_WITH_WATCH + (activeOnly ? ' WHERE m.active' : '') + ' ORDER BY m.id ASC'
    const res = await this.db.query<any>(sql)
    return res.rows.map(mapMonitorRow)
  }

  async getMonitorById(id: number): Promise<MonitorRow | null> {
    const res = await this.db.query<any>(MONITORS_WITH_WATCH + ' WHERE m.id = $1', [id])
    return res.rows[0] ? mapMonitorRow(res.rows[0]) : null
  }

  /**
   * 仅按独立 Push 令牌查（恒定时间比对，拒绝 sha256: 明文冒充）。
   */
  async getMonitorByPushToken(token: string): Promise<MonitorRow | null> {
    if (!token || token.length > 256 || /^sha256:/i.test(token)) return null
    const res = await this.db.query<any>(
      "SELECT * FROM monitors WHERE type = 'push' AND push_token IS NOT NULL ORDER BY id ASC",
    )
    for (const row of res.rows) {
      if (matchPushToken(token, String(row.push_token))) {
        return mapMonitorRow(row)
      }
    }
    return null
  }

  /** 轮换 Push 令牌：明文只返回一次，库里仅存 sha256 哈希。 */
  async rotatePushToken(id: number): Promise<string | null> {
    const monitor = await this.getMonitorById(id)
    if (!monitor || monitor.type !== 'push') return null
    const token = generatePushToken()
    await this.updateMonitor(id, { push_token: hashPushToken(token) })
    return token
  }

  async getMonitorsByGroup(groupName: string): Promise<MonitorRow[]> {
    const res = await this.db.query<any>(
      'SELECT * FROM monitors WHERE group_name = $1 ORDER BY id ASC',
      [groupName],
    )
    return res.rows.map(mapMonitorRow)
  }

  async createStandalone(row: MonitorRow, graceS: number | null) {
    return this.uow.withTransaction(async tx => {
      // 同名创建串行。等锁和查重必须分两条语句，后者在 READ COMMITTED 下取新快照。
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', ['monitor:' + row.name])
      const names = await tx.query<{ name: string }>('SELECT name FROM monitors')
      if (names.rows.some(m => m.name.trim() === row.name)) return null
      const store = new PgMonitorRepository(tx, this.uow, this.secretKey)
      const { id: _, created_at, updated_at, ...fields } = row
      const id = await store.insertMonitor(fields)
      if (graceS !== null) await store.writeWatch(tx, id, graceS)
      return (await store.getMonitorById(id))!
    }, { isolationLevel: 'read committed' })
  }

  private async project(tx: QueryExecutor, id: number, change?: WatchChange) {
    // 写心跳也先锁监控行，保证同项序列号与提交顺序一致。重置监视行前锁住断报状态。
    const monitor = (await tx.query<{ name: string; active: boolean }>(
      'SELECT name, active FROM monitors WHERE id = $1 FOR UPDATE', [id])).rows[0]
    if (!monitor) return
    const watch = (await tx.query<{ missing_since: Date | null }>(
      'SELECT missing_since FROM push_watch WHERE monitor_id = $1 FOR UPDATE', [id])).rows[0]
    // BIGINT 游标以驱动原始值回写，避免超大 ID 的精度损失。
    const beats = (await tx.query<IncidentBeat>(pgParams(pendingBeats), [id, id])).rows
    const monitorName = String(monitor.name ?? '')
    for (const [sql, args] of projectIncidents(id, monitor.active, beats, watch?.missing_since ?? null, change)) {
      if (sql.startsWith('INSERT INTO incidents')) {
        const res = await tx.query<{ id: string | number; kind: string; opened_at: Date | string; occurrences: number }>(
          pgParams(sql + ' RETURNING id, kind, opened_at, occurrences'), args,
        )
        for (const inc of res.rows) {
          if (Number(inc.occurrences) === 1) {
            const incidentId = Number(inc.id)
            const occurredAt = inc.opened_at instanceof Date ? inc.opened_at.toISOString() : String(inc.opened_at)
            await publishEventInPgTx(tx, {
              type: 'monitor.incident.opened',
              source: 'monitor',
              sourceKey: `monitor:incident:${incidentId}:opened`,
              resourceKind: 'monitor',
              resourceId: String(id),
              occurredAt,
              severity: inc.kind === 'missing' ? 'warning' : 'critical',
              summary: `Monitor incident opened: ${monitorName || `#${id}`} (${String(inc.kind)})`,
              payload: { incidentId, monitorId: id, monitorName, kind: String(inc.kind) },
            })
          }
        }
      } else if (sql.startsWith('UPDATE incidents SET ended_at')) {
        const res = await tx.query<{ id: string | number; kind: string; opened_at: Date | string; ended_at: Date | string; end_reason: string | null }>(
          pgParams(sql + ' RETURNING id, kind, opened_at, ended_at, end_reason'), args,
        )
        for (const inc of res.rows) {
          const incidentId = Number(inc.id)
          const occurredAt = inc.ended_at instanceof Date ? inc.ended_at.toISOString() : String(inc.ended_at)
          await publishEventInPgTx(tx, {
            type: 'monitor.incident.closed',
            source: 'monitor',
            sourceKey: `monitor:incident:${incidentId}:closed`,
            resourceKind: 'monitor',
            resourceId: String(id),
            occurredAt,
            severity: 'info',
            summary: `Monitor incident closed: ${monitorName || `#${id}`} (${String(inc.end_reason ?? 'recovered')})`,
            payload: { incidentId, monitorId: id, monitorName, kind: String(inc.kind), endReason: String(inc.end_reason ?? 'recovered') },
          })
        }
      } else {
        await tx.query(pgParams(sql), args)
      }
    }
  }

  projectBeat(id: number) {
    return this.uow.withTransaction(tx => this.project(tx, id))
  }

  async reconcileIncidents() {
    const pending = await this.db.query<{ id: string }>(pendingMonitors)
    for (const row of pending.rows) await this.projectBeat(Number(row.id))
  }

  async configureWatch(id: number, graceS: number | null) {
    await this.uow.withTransaction(async tx => {
      await this.project(tx, id, 'reconfigured')
      await this.writeWatch(tx, id, graceS)
    })
  }

  private async writeWatch(tx: QueryExecutor, id: number, graceS: number | null) {
    if (graceS === null) {
      await tx.query('DELETE FROM push_watch WHERE monitor_id = $1', [id])
      return
    }
    await tx.query(`INSERT INTO push_watch(monitor_id, grace_s, armed_at) VALUES ($1,$2,now())
      ON CONFLICT (monitor_id) DO UPDATE SET grace_s = EXCLUDED.grace_s, armed_at = now(),
        last_received_at = NULL, missing_since = NULL, notified_at = NULL`, [id, graceS])
  }

  async setActive(id: number, active: boolean) {
    await this.uow.withTransaction(async tx => {
      await this.project(tx, id, active ? 'reconfigured' : 'paused')
      await tx.query('UPDATE monitors SET active = $2, updated_at = now() WHERE id = $1', [id, active])
      await tx.query(`UPDATE push_watch SET armed_at = now(), last_received_at = NULL,
        missing_since = NULL, notified_at = NULL WHERE monitor_id = $1`, [id])
    })
  }

  async receivePush(beat: Omit<HeartbeatRow, 'id'>, token: string) {
    return this.uow.withTransaction(async tx => {
      // 请求体读完后在行锁内再确认令牌，避免轮换或暂停与入库交错。
      const { rows } = await tx.query<{ push_token: string }>(
        "SELECT push_token FROM monitors WHERE id = $1 AND type = 'push' AND active FOR UPDATE",
        [beat.monitor_id],
      )
      if (!rows[0]?.push_token || !matchPushToken(token, rows[0].push_token)) return null
      await this.project(tx, beat.monitor_id, 'reported')
      const id = await this.insertHeartbeat(tx, beat)
      await tx.query(`UPDATE push_watch SET last_received_at = clock_timestamp(),
        missing_since = NULL, notified_at = NULL WHERE monitor_id = $1`, [beat.monitor_id])
      return id
    })
  }

  async scanMissing() {
    const due = `m.active AND m.type = 'push' AND w.missing_since IS NULL
      AND now() > GREATEST(w.armed_at, COALESCE(w.last_received_at, w.armed_at))
        + make_interval(secs => m.interval + w.grace_s)`
    return this.uow.withTransaction(async tx => {
      // 与 project 一样先锁观测项。跳过其他实例正在处理的行，下一轮再扫。
      const candidates = await tx.query<{ id: string }>(`SELECT m.id FROM monitors m
        JOIN push_watch w ON m.id = w.monitor_id WHERE ${due}
        ORDER BY m.id FOR UPDATE OF m SKIP LOCKED`)
      if (!candidates.rows.length) return 0
      // 在拿锁后的新快照中复核截止时间，避免覆盖刚刚收到的实报。
      const res = await tx.query(`UPDATE push_watch w SET missing_since = now(), notified_at = now()
        FROM monitors m WHERE m.id = w.monitor_id AND m.id = ANY($1::bigint[]) AND ${due}
        RETURNING w.monitor_id`, [candidates.rows.map(row => row.id)])
      return res.rows.length
    }, { isolationLevel: 'read committed' })
  }

  async insertMonitor(m: Partial<MonitorRow>): Promise<number> {
    const now = new Date().toISOString()
    const name = m.name ?? ''
    const type = m.type ?? 'http'
    const group_name = m.group_name ?? ''
    const active = m.active !== undefined ? Boolean(m.active) : true
    const interval = m.interval !== undefined ? Number(m.interval) : 60
    const timeout = m.timeout !== undefined ? Number(m.timeout) : 20
    const maxretries = m.maxretries !== undefined ? Number(m.maxretries) : 1
    const retry_interval = clampRetryInterval(m.retry_interval)
    const show_msg = Boolean(m.show_msg)
    const url = m.url ?? null
    const keyword = m.keyword ?? null
    const invert_keyword = Boolean(m.invert_keyword)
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
    const policy_json = normalizePolicyParam(m.policy_json)
    const description = m.description ?? ''
    const created_at = m.created_at ?? now
    const updated_at = m.updated_at ?? now

    if (m.id !== undefined && m.id !== null) {
      await this.db.query(
        `INSERT INTO monitors (
          id, name, type, group_name, active, interval, timeout, maxretries,
          retry_interval, show_msg,
          url, keyword, invert_keyword, accepted_statuscodes, hostname, port,
          ssh_username, ssh_password, ssh_private_key, ssh_passphrase,
          ssh_auth_method, ssh_command, push_token, outbound_mode,
          policy_json, description, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8,
          $9, $10,
          $11, $12, $13, $14, $15, $16,
          $17, $18, $19, $20,
          $21, $22, $23, $24,
          $25::jsonb, $26, $27, $28
        )`,
        [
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
          updated_at,
        ],
      )
      return Number(m.id)
    }

    const res = await this.db.query<{ id: string | number }>(
      `INSERT INTO monitors (
        name, type, group_name, active, interval, timeout, maxretries,
        retry_interval, show_msg,
        url, keyword, invert_keyword, accepted_statuscodes, hostname, port,
        ssh_username, ssh_password, ssh_private_key, ssh_passphrase,
        ssh_auth_method, ssh_command, push_token, outbound_mode,
        policy_json, description, created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7,
        $8, $9,
        $10, $11, $12, $13, $14, $15,
        $16, $17, $18, $19,
        $20, $21, $22, $23,
        $24::jsonb, $25, $26, $27
      )
      RETURNING id`,
      [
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
        updated_at,
      ],
    )
    return Number(res.rows[0].id)
  }

  async updateMonitor(id: number, patch: Partial<MonitorRow>): Promise<boolean> {
    const sets: string[] = []
    const values: unknown[] = []
    let idx = 1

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
      if (!(key in patch) || patch[key] === undefined) continue
      if (key === 'active' || key === 'show_msg' || key === 'invert_keyword') {
        sets.push(`${key} = $${idx++}`)
        values.push(Boolean(patch[key]))
      } else if (key === 'retry_interval') {
        sets.push(`${key} = $${idx++}`)
        values.push(clampRetryInterval(patch[key]))
      } else if (key === 'policy_json') {
        sets.push(`${key} = $${idx++}::jsonb`)
        values.push(normalizePolicyParam(patch[key]))
      } else if (key === 'ssh_password' || key === 'ssh_private_key' || key === 'ssh_passphrase') {
        sets.push(`${key} = $${idx++}`)
        values.push(sealIfNeeded(patch[key] as string | null, this.secretKey))
      } else {
        sets.push(`${key} = $${idx++}`)
        values.push(patch[key] ?? null)
      }
    }

    sets.push(`updated_at = $${idx++}`)
    values.push(patch.updated_at ?? new Date().toISOString())
    values.push(id)

    const res = await this.db.query(
      `UPDATE monitors SET ${sets.join(', ')} WHERE id = $${idx}`,
      values,
    )
    return (res.rowCount ?? 0) > 0
  }

  /** 原子删除观测项（ON DELETE CASCADE 自动清理 heartbeats，无全库 VACUUM INTO）。 */
  async deleteMonitor(id: number): Promise<boolean> {
    return this.uow.withTransaction(async tx => {
      await this.project(tx, id, 'deleted')
      const res = await tx.query('DELETE FROM monitors WHERE id = $1', [id])
      return (res.rowCount ?? 0) > 0
    })
  }

  async deleteMonitorsByGroup(groupName: string): Promise<number> {
    return this.uow.withTransaction(async tx => {
      const ids = (await tx.query<{ id: string }>(
        'SELECT id FROM monitors WHERE group_name = $1 ORDER BY id FOR UPDATE', [groupName])).rows.map(r => Number(r.id))
      for (const id of ids) await this.project(tx, id, 'deleted')
      const res = await tx.query('DELETE FROM monitors WHERE id = ANY($1::bigint[])', [ids])
      return res.rowCount ?? 0
    })
  }

  async recordHeartbeat(beat: Omit<HeartbeatRow, 'id'>): Promise<number> {
    return this.uow.withTransaction(async tx => {
      await tx.query('SELECT id FROM monitors WHERE id = $1 FOR UPDATE', [beat.monitor_id])
      return this.insertHeartbeat(tx, beat)
    })
  }

  private async insertHeartbeat(tx: QueryExecutor, beat: Omit<HeartbeatRow, 'id'>) {
    const res = await tx.query<{ id: string | number }>(
      `INSERT INTO heartbeats (
         monitor_id, status, ping, msg, time, duration, down_count,
         outbound_mode, outbound_result, outbound_version
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id`,
      [
        beat.monitor_id,
        beat.status,
        beat.ping !== undefined ? beat.ping : null,
        beat.msg ?? '',
        beat.time ?? new Date().toISOString(),
        beat.duration ?? 0,
        beat.down_count ?? 0,
        beat.outbound_mode ?? null,
        beat.outbound_result ?? null,
        beat.outbound_version ?? null,
      ],
    )
    return Number(res.rows[0].id)
  }

  async getRecentHeartbeats(monitorId: number, limit = 100): Promise<HeartbeatRow[]> {
    if (limit <= 0) return []
    const res = await this.db.query<any>(
      `SELECT * FROM heartbeats
       WHERE monitor_id = $1
       ORDER BY time DESC, id DESC
       LIMIT $2`,
      [monitorId, limit],
    )
    return res.rows.map(mapHeartbeatRow)
  }

  async getLatestHeartbeat(monitorId: number): Promise<HeartbeatRow | null> {
    const res = await this.db.query<any>(
      `SELECT * FROM heartbeats
       WHERE monitor_id = $1
       ORDER BY time DESC, id DESC
       LIMIT 1`,
      [monitorId],
    )
    return res.rows[0] ? mapHeartbeatRow(res.rows[0]) : null
  }

  /** 单条 CROSS JOIN LATERAL 批量读取最新心跳，命中 idx_heartbeats_monitor_time_id 索引早停，避免全表扫描。 */
  async getLatestHeartbeats(monitorIds?: number[]): Promise<Map<number, HeartbeatRow>> {
    const out = new Map<number, HeartbeatRow>()
    if (monitorIds !== undefined) {
      const unique = [...new Set(monitorIds)]
      if (unique.length === 0) return out
      const res = await this.db.query<any>(
        `SELECT h.*
         FROM unnest($1::bigint[]) AS m(id)
         CROSS JOIN LATERAL (
           SELECT *
           FROM heartbeats
           WHERE monitor_id = m.id
           ORDER BY time DESC, id DESC
           LIMIT 1
         ) h
         ORDER BY h.monitor_id ASC`,
        [unique],
      )
      for (const row of res.rows) {
        const hb = mapHeartbeatRow(row)
        out.set(hb.monitor_id, hb)
      }
      return out
    }
    const res = await this.db.query<any>(
      `SELECT h.*
       FROM monitors m
       CROSS JOIN LATERAL (
         SELECT *
         FROM heartbeats
         WHERE monitor_id = m.id
         ORDER BY time DESC, id DESC
         LIMIT 1
       ) h
       ORDER BY h.monitor_id ASC`,
    )
    for (const row of res.rows) {
      const hb = mapHeartbeatRow(row)
      out.set(hb.monitor_id, hb)
    }
    return out
  }

  /**
   * 单条 CROSS JOIN LATERAL 批量读取每个监控最近 limit 条心跳（按 time DESC, id DESC 排序）。
   * 精准命中 idx_heartbeats_monitor_time_id (monitor_id, time DESC, id DESC) 索引早停。
   */
  async getRecentHeartbeatsBatch(monitorIds: number[], limit = 100): Promise<Map<number, HeartbeatRow[]>> {
    const out = new Map<number, HeartbeatRow[]>()
    if (monitorIds.length === 0 || limit <= 0) return out
    const unique = [...new Set(monitorIds)]
    for (const id of unique) out.set(id, [])

    const res = await this.db.query<any>(
      `SELECT h.*
       FROM unnest($1::bigint[]) AS m(id)
       CROSS JOIN LATERAL (
         SELECT *
         FROM heartbeats
         WHERE monitor_id = m.id
         ORDER BY time DESC, id DESC
         LIMIT $2
       ) h
       ORDER BY h.monitor_id ASC, h.time DESC, h.id DESC`,
      [unique, limit],
    )
    for (const row of res.rows) {
      const hb = mapHeartbeatRow(row)
      const bucket = out.get(hb.monitor_id)
      if (bucket) bucket.push(hb)
      else out.set(hb.monitor_id, [hb])
    }
    return out
  }

  /** 单条聚合查询统计 cutoffIso 之后各监控 24h 可用率（排除维护 status=3）。 */
  async getUptime24h(cutoffIso: string): Promise<Map<number, { total: number; up: number; pct: number }>> {
    const out = new Map<number, { total: number; up: number; pct: number }>()
    const res = await this.db.query<{ monitor_id: string | number; total: string | number; up_count: string | number }>(
      `SELECT monitor_id,
              COUNT(*) AS total,
              SUM(CASE WHEN status = 1 THEN 1 ELSE 0 END) AS up_count
       FROM heartbeats
       WHERE time >= $1 AND status IN (0, 1, 2)
       GROUP BY monitor_id`,
      [cutoffIso],
    )
    for (const r of res.rows) {
      const total = Number(r.total)
      const up = Number(r.up_count)
      if (total > 0) {
        out.set(Number(r.monitor_id), { total, up, pct: up / total })
      }
    }
    return out
  }

  /** 参数化清理过期心跳（默认保留 7 天）。 */
  async pruneHeartbeats(keepDays = 7): Promise<number> {
    const cutoff = new Date(Date.now() - keepDays * 86400 * 1000).toISOString()
    const res = await this.db.query('DELETE FROM heartbeats WHERE time < $1', [cutoff])
    return res.rowCount ?? 0
  }
}

/** PostgreSQL 模式下删除观测项不再全库 VACUUM INTO，依赖 ON DELETE CASCADE 与 PG PITR/备份。 */
export class PgMonitorBackupAdapter implements MonitorBackupPort {
  backupBeforeDelete(): null {
    return null
  }

  refreshSnapshot(_store: MonitorRepository): void {
    // PG 模式真源在数据库内，无需异步覆盖本地 Markdown 快照文件
  }
}
