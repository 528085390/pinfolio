import { t } from '../../../i18n.js'
import { encryptText, isEncrypted, readSecret } from '../../../secrets/crypto.js'
import type { QueryExecutor, UnitOfWork } from '../../../shared/domain/unit-of-work.js'
import { parseHosts, type HostMeta, type MetricsConfig } from '../domain/hostmeta.js'
import type { HostsConfigRepository } from '../domain/repositories.js'

export const METRICS_BASE_KEY = 'metrics.base'

function parseJsonArray<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[]
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value)
      return Array.isArray(parsed) ? (parsed as T[]) : []
    } catch {
      return []
    }
  }
  return []
}

function rowToHostMeta(row: any): HostMeta {
  const units = parseJsonArray<string>(row.units)
  const disks = parseJsonArray<string>(row.disks)
  const monitors = parseJsonArray<number>(row.monitors)
    .map((n) => Number(n))
    .filter((n) => Number.isFinite(n) && n > 0)
  const meta: HostMeta = {
    id: String(row.id),
    label: String(row.label ?? row.id),
    note: String(row.note ?? ''),
  }
  if (row.paused) meta.paused = true
  if (units.length) meta.units = units
  if (disks.length) meta.disks = disks
  if (row.address) meta.address = String(row.address)
  if (monitors.length) meta.monitors = monitors
  if (row.group_id !== null && row.group_id !== undefined) meta.group = Number(row.group_id)
  if (row.expires) meta.expires = String(row.expires)
  return meta
}

function normalizeBase(raw: string): string {
  const trimmed = raw.trim()
  return trimmed ? trimmed.replace(/\/+$/, '') + '/' : ''
}

/**
 * PostgreSQL 17 主机配置仓储（host_configs + settings['metrics.base']）。
 * - 凭据（metrics.base）支持 enc:v1: 加密存储与透明解密；
 * - saveHostWithMonitors 将主机配置与关联观测探针写入同一 UnitOfWork 事务，彻底消除跨存储半成功；
 * - exportMetricsConfigJson / importMetricsConfigJson 兼容现有 metrics.json 格式往返。
 */
export class PgHostsConfigRepository implements HostsConfigRepository {
  constructor(
    private readonly db: QueryExecutor,
    private readonly uow: UnitOfWork,
    private readonly secretKeyLoader?: () => Buffer,
    private readonly afterSave?: () => Promise<void>,
  ) {}

  private sealBase(raw: string): string {
    const trimmed = raw.trim()
    if (!trimmed) return ''
    if (!this.secretKeyLoader || isEncrypted(trimmed)) return trimmed
    return encryptText(trimmed, this.secretKeyLoader())
  }

  private unsealBase(stored: string): string {
    const trimmed = stored.trim()
    if (!trimmed) return ''
    if (!isEncrypted(trimmed)) return trimmed
    if (!this.secretKeyLoader) {
      throw new Error(t('metrics.base 已加密但未提供解密密钥'))
    }
    return readSecret(trimmed, this.secretKeyLoader())
  }

  async getConfig(): Promise<MetricsConfig> {
    const baseRes = await this.db.query<{ value: string }>(
      'SELECT value FROM settings WHERE key = $1',
      [METRICS_BASE_KEY],
    )
    const rawBase = baseRes.rows[0]?.value ?? ''
    const base = rawBase ? normalizeBase(this.unsealBase(rawBase)) : ''

    const hostsRes = await this.db.query<any>(
      `SELECT id, label, note, paused, units, disks, address, monitors, group_id, expires, sort_order
       FROM host_configs
       ORDER BY sort_order ASC, id ASC`,
    )
    const hosts = hostsRes.rows.map(rowToHostMeta)
    return { base, hosts }
  }

  async saveBase(base: string): Promise<void> {
    const sealed = this.sealBase(base)
    await this.db.query(
      `INSERT INTO settings (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [METRICS_BASE_KEY, sealed],
    )
  }

  private async upsertHostRowInTx(h: HostMeta, sortOrder: number, now: string): Promise<void> {
    await this.db.query(
      `INSERT INTO host_configs (
         id, label, note, paused, units, disks, address, monitors, group_id, expires, sort_order, updated_at
       ) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8::jsonb, $9, $10, $11, $12)
       ON CONFLICT (id) DO UPDATE SET
         label = EXCLUDED.label,
         note = EXCLUDED.note,
         paused = EXCLUDED.paused,
         units = EXCLUDED.units,
         disks = EXCLUDED.disks,
         address = EXCLUDED.address,
         monitors = EXCLUDED.monitors,
         group_id = EXCLUDED.group_id,
         expires = EXCLUDED.expires,
         sort_order = EXCLUDED.sort_order,
         updated_at = EXCLUDED.updated_at`,
      [
        h.id,
        h.label || h.id,
        h.note ?? '',
        Boolean(h.paused),
        JSON.stringify(h.units ?? []),
        JSON.stringify(h.disks ?? []),
        h.address ?? null,
        JSON.stringify(h.monitors ?? []),
        h.group ?? null,
        h.expires ?? null,
        sortOrder,
        now,
      ],
    )
  }

  async saveHosts(hosts: HostMeta[]): Promise<HostMeta[]> {
    const now = new Date().toISOString()
    await this.uow.withTransaction(async () => {
      const ids = hosts.map((h) => h.id)
      if (ids.length === 0) {
        await this.db.query('DELETE FROM host_configs')
      } else {
        await this.db.query('DELETE FROM host_configs WHERE NOT (id = ANY($1::text[]))', [ids])
      }
      for (let i = 0; i < hosts.length; i++) {
        await this.upsertHostRowInTx(hosts[i], i, now)
      }
      await this.afterSave?.()
    })
    return (await this.getConfig()).hosts
  }

  /**
   * 原子创建/更新主机配置并同步创建关联观测探针（同一 UnitOfWork 事务）。
   * 若回调 createMonitors 抛错，host_configs 写入一并回滚——彻底消除跨存储半成功。
   */
  async saveHostWithMonitors(
    host: HostMeta,
    createMonitors: (host: HostMeta) => Promise<number[]>,
  ): Promise<{ host: HostMeta; monitorIds: number[] }> {
    return this.uow.withTransaction(async () => {
      const now = new Date().toISOString()
      const maxRes = await this.db.query<{ m: string | number | null }>(
        'SELECT COALESCE(MAX(sort_order), -1) AS m FROM host_configs',
      )
      const sortOrder = Number(maxRes.rows[0]?.m ?? -1) + 1
      await this.upsertHostRowInTx(host, sortOrder, now)

      const monitorIds = await createMonitors(host)
      const mergedMonitors = [...new Set([...(host.monitors ?? []), ...monitorIds])]
      const updatedHost: HostMeta = {
        ...host,
        ...(mergedMonitors.length ? { monitors: mergedMonitors } : {}),
      }
      if (monitorIds.length > 0) {
        await this.db.query(
          `UPDATE host_configs
           SET monitors = $2::jsonb, updated_at = $3
           WHERE id = $1`,
          [host.id, JSON.stringify(mergedMonitors), now],
        )
      }
      return { host: updatedHost, monitorIds }
    })
  }

  /** 导出兼容 metrics.json 结构的 JSON 字符串（凭据按库中 enc:v1: 原样或脱敏保留）。 */
  async exportMetricsConfigJson(): Promise<string> {
    const baseRes = await this.db.query<{ value: string }>(
      'SELECT value FROM settings WHERE key = $1',
      [METRICS_BASE_KEY],
    )
    const hostsRes = await this.db.query<any>(
      `SELECT id, label, note, paused, units, disks, address, monitors, group_id, expires, sort_order
       FROM host_configs
       ORDER BY sort_order ASC, id ASC`,
    )
    const payload = {
      base: baseRes.rows[0]?.value ?? '',
      hosts: hostsRes.rows.map(rowToHostMeta),
    }
    return JSON.stringify(payload, null, 2) + '\n'
  }

  /** 从 metrics.json 文本导入配置（单事务原子替换 host_configs 与 settings['metrics.base']）。 */
  async importMetricsConfigJson(raw: string): Promise<MetricsConfig> {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(t('metrics.json 必须是 JSON 对象'))
    }
    const rawBase = typeof (parsed as any).base === 'string' ? (parsed as any).base.trim() : ''
    const rawHosts = Array.isArray((parsed as any).hosts) ? parseHosts((parsed as any).hosts) : []
    const now = new Date().toISOString()

    await this.uow.withTransaction(async () => {
      await this.saveBase(rawBase)
      await this.db.query('DELETE FROM host_configs')
      for (let i = 0; i < rawHosts.length; i++) {
        await this.upsertHostRowInTx(rawHosts[i], i, now)
      }
    })
    return this.getConfig()
  }
}
