import { t } from '../../../i18n.js'
import { createHash } from 'node:crypto'
import { ConflictError, ValidationError } from '../../../shared/domain/errors.js'
import type { QueryExecutor, UnitOfWork } from '../../../shared/domain/unit-of-work.js'
import {
  parseServices,
  type DeployKind,
  type DeployRec,
  type ServerRec,
  type ServiceRec,
  type ServicesData,
  type ServicesImportDiagnostics,
  type ServicesImportResult,
  type ServicesLedger,
  type ServicesPayload,
  type ServicesSaveOptions,
} from '../domain/model.js'
import type { ServicesLedgerRepository } from '../domain/repositories.js'

const MONITOR_LABELS_SETTING_KEY = 'services.monitorLabels'
const SERVICES_LOCK_KEY = 778802026
const MAX_REVISIONS = 20
const PG_LEDGER_SOURCE = 'postgres:services'

function toNumArray(value: unknown): number[] {
  let arr: unknown[] = []
  if (Array.isArray(value)) {
    arr = value
  } else if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value || '[]')
      if (Array.isArray(parsed)) arr = parsed
    } catch {
      arr = []
    }
  }
  const out = new Set<number>()
  for (const item of arr) {
    const n = Number(item)
    if (Number.isSafeInteger(n) && n > 0) out.add(n)
  }
  return [...out].sort((a, b) => a - b)
}

function toStringRecord(value: unknown): Record<string, string> {
  if (!value) return {}
  let obj: unknown = value
  if (typeof value === 'string') {
    try {
      obj = JSON.parse(value)
    } catch {
      return {}
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (typeof v === 'string' && v.trim()) out[k] = v.trim()
  }
  return out
}

function optStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function optId(value: unknown): number | undefined {
  if (value === null || value === undefined) return undefined
  const n = Number(value)
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

export type ServiceRevisionSummary = {
  version: number
  sha256: string
  source: string
  note: string
  createdAt: string
}

/**
 * PostgreSQL 17 关系化服务台账仓储（决策 A）。
 * - 关系表：service_servers / services / service_deployments + settings['services.monitorLabels']
 * - 版本与并发控制：service_revisions 维护全局递增 version + 乐观锁 expectedVersion（冲突抛 409）
 * - 历史快照自动裁剪仅保留最近 20 份
 * - 提供与 services.json 完全同构的 JSON 导出/导入契约
 */
export class PgServicesRepository implements ServicesLedgerRepository {
  constructor(
    private readonly db: QueryExecutor,
    private readonly uow: UnitOfWork,
    private readonly afterSave?: () => Promise<void>,
  ) {}

  private async readCurrentState(
    exec: QueryExecutor,
  ): Promise<{ data: ServicesData; version: number }> {
    const [srvRes, svcRes, depRes, lblRes, verRes] = await Promise.all([
      exec.query<any>(
        `SELECT id, name, vendor, ip, ssh_user, note, doc, asset_id, monitor_id, monitors
         FROM service_servers
         ORDER BY sort_order ASC, id ASC`,
      ),
      exec.query<any>(
        `SELECT id, name, kind, summary, doc, asset_id, monitor_id
         FROM services
         ORDER BY sort_order ASC, id ASC`,
      ),
      exec.query<any>(
        `SELECT server_id, service_id, path, runtime, port, monitors, url, note, autostart, asset_id, monitor_id
         FROM service_deployments
         ORDER BY server_id ASC, service_id ASC, id ASC`,
      ),
      exec.query<{ value: string }>(
        'SELECT value FROM settings WHERE key = $1',
        [MONITOR_LABELS_SETTING_KEY],
      ),
      exec.query<{ v: string | number }>(
        'SELECT COALESCE(MAX(version), 0)::bigint AS v FROM service_revisions',
      ),
    ])

    const servers: ServerRec[] = srvRes.rows.map((r) => {
      const assetId = optId(r.asset_id)
      const monitorId = optId(r.monitor_id)
      const note = optStr(r.note)
      const doc = optStr(r.doc)
      return {
        ...(assetId !== undefined && { assetId }),
        ...(monitorId !== undefined && { monitorId }),
        id: String(r.id),
        name: String(r.name),
        vendor: String(r.vendor ?? ''),
        ip: String(r.ip ?? ''),
        user: String(r.ssh_user ?? ''),
        ...(note !== undefined && { note }),
        ...(doc !== undefined && { doc }),
        monitors: toNumArray(r.monitors),
      }
    })

    const services: ServiceRec[] = svcRes.rows.map((r) => {
      const assetId = optId(r.asset_id)
      const monitorId = optId(r.monitor_id)
      const doc = optStr(r.doc)
      return {
        ...(assetId !== undefined && { assetId }),
        ...(monitorId !== undefined && { monitorId }),
        id: String(r.id),
        name: String(r.name),
        kind: String(r.kind) as DeployKind,
        summary: String(r.summary ?? ''),
        ...(doc !== undefined && { doc }),
      }
    })

    const deploys: DeployRec[] = depRes.rows.map((r) => {
      const assetId = optId(r.asset_id)
      const monitorId = optId(r.monitor_id)
      const port = optStr(r.port)
      const url = optStr(r.url)
      const note = optStr(r.note)
      return {
        ...(assetId !== undefined && { assetId }),
        ...(monitorId !== undefined && { monitorId }),
        server: String(r.server_id),
        service: String(r.service_id),
        path: String(r.path ?? ''),
        runtime: String(r.runtime ?? ''),
        ...(port !== undefined && { port }),
        monitor: toNumArray(r.monitors),
        ...(url !== undefined && { url }),
        ...(note !== undefined && { note }),
        ...(r.autostart === true && { autostart: true }),
      }
    })

    const monitors = toStringRecord(lblRes.rows[0]?.value)
    const version = Number(verRes.rows[0]?.v ?? 0)
    return { data: { servers, services, deploys, monitors }, version }
  }

  async readLedger(): Promise<ServicesLedger> {
    const { data } = await this.readCurrentState(this.db)
    return {
      status: 'ok',
      path: PG_LEDGER_SOURCE,
      raw: JSON.stringify(data),
      data,
    }
  }

  async load(): Promise<ServicesPayload> {
    const { data, version } = await this.readCurrentState(this.db)
    return { ...data, file: PG_LEDGER_SOURCE, version }
  }

  async save(data: ServicesData, opts: ServicesSaveOptions = {}): Promise<ServicesPayload> {
    const normalized = parseServices(data)
    return this.uow.withTransaction(async (tx) => {
      // 事务级咨询锁串行化台账版本递增，避免并发事务同时计算相同 nextVersion
      await tx.query('SELECT pg_advisory_xact_lock($1)', [SERVICES_LOCK_KEY])

      const verRes = await tx.query<{ v: string | number }>(
        'SELECT COALESCE(MAX(version), 0)::bigint AS v FROM service_revisions',
      )
      const currentVersion = Number(verRes.rows[0]?.v ?? 0)

      if (opts.expectedVersion !== undefined && opts.expectedVersion !== currentVersion) {
        throw new ConflictError(
          t('服务台账版本冲突：期望 {expectedVersion}，当前 {currentVersion}', { expectedVersion: opts.expectedVersion, currentVersion }),
          { code: 'conflict', includeCode: true },
        )
      }

      const nextVersion = currentVersion + 1
      const now = new Date().toISOString()

      await tx.query('DELETE FROM service_deployments')
      await tx.query('DELETE FROM service_servers')
      await tx.query('DELETE FROM services')

      for (let i = 0; i < normalized.servers.length; i++) {
        const s = normalized.servers[i]
        await tx.query(
          `INSERT INTO service_servers (
             id, name, vendor, ip, ssh_user, note, doc, asset_id, monitor_id, monitors, sort_order, updated_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12)`,
          [
            s.id,
            s.name,
            s.vendor,
            s.ip,
            s.user,
            s.note ?? null,
            s.doc ?? null,
            s.assetId ?? null,
            s.monitorId ?? null,
            JSON.stringify(s.monitors ?? []),
            i,
            now,
          ],
        )
      }

      for (let i = 0; i < normalized.services.length; i++) {
        const s = normalized.services[i]
        await tx.query(
          `INSERT INTO services (
             id, name, kind, summary, doc, asset_id, monitor_id, sort_order, updated_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [
            s.id,
            s.name,
            s.kind,
            s.summary,
            s.doc ?? null,
            s.assetId ?? null,
            s.monitorId ?? null,
            i,
            now,
          ],
        )
      }

      for (const d of normalized.deploys) {
        await tx.query(
          `INSERT INTO service_deployments (
             server_id, service_id, path, runtime, port, monitors, url, note, autostart, asset_id, monitor_id
           ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11)`,
          [
            d.server,
            d.service,
            d.path,
            d.runtime,
            d.port ?? null,
            JSON.stringify(d.monitor ?? []),
            d.url ?? null,
            d.note ?? null,
            d.autostart === true,
            d.assetId ?? null,
            d.monitorId ?? null,
          ],
        )
      }

      await tx.query(
        `INSERT INTO settings (key, value)
         VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [MONITOR_LABELS_SETTING_KEY, JSON.stringify(normalized.monitors)],
      )

      const snapshotJson = JSON.stringify(normalized)
      await tx.query(
        `INSERT INTO service_revisions (version, snapshot, sha256, source, note, created_at)
         VALUES ($1, $2::jsonb, $3, $4, $5, $6)`,
        [
          nextVersion,
          snapshotJson,
          sha256Hex(snapshotJson),
          opts.source ?? 'api',
          opts.note ?? '',
          now,
        ],
      )

      await tx.query(
        `DELETE FROM service_revisions
         WHERE version NOT IN (
           SELECT version FROM service_revisions ORDER BY version DESC LIMIT $1
         )`,
        [MAX_REVISIONS],
      )

      await this.afterSave?.()
      return { ...normalized, file: PG_LEDGER_SOURCE, version: nextVersion }
    })
  }

  async listBackups(): Promise<string[]> {
    const res = await this.db.query<{ version: string | number }>(
      'SELECT version FROM service_revisions ORDER BY version DESC',
    )
    return res.rows.map((r) => `rev-${r.version}`)
  }

  async listRevisions(): Promise<ServiceRevisionSummary[]> {
    const res = await this.db.query<{
      version: string | number
      sha256: string
      source: string
      note: string
      created_at: Date | string
    }>(
      'SELECT version, sha256, source, note, created_at FROM service_revisions ORDER BY version DESC',
    )
    return res.rows.map((r) => ({
      version: Number(r.version),
      sha256: r.sha256,
      source: r.source,
      note: r.note,
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
    }))
  }

  async exportLedgerJson(): Promise<string> {
    const { data } = await this.readCurrentState(this.db)
    return JSON.stringify(
      {
        servers: data.servers,
        services: data.services,
        deploys: data.deploys,
        monitors: data.monitors,
      },
      null,
      2,
    ) + '\n'
  }

  async importLedgerJson(
    rawJson: string,
    opts: ServicesSaveOptions = {},
  ): Promise<ServicesImportResult> {
    let parsed: unknown
    try {
      parsed = JSON.parse(rawJson)
    } catch (e: any) {
      throw new ValidationError(t('JSON 解析失败: {reason}', { reason: String(e?.message ?? e) }), {
        code: 'invalid',
        includeCode: true,
      })
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ValidationError(t('台账 JSON 顶层必须是对象'), {
        code: 'invalid',
        includeCode: true,
      })
    }

    const root = parsed as Record<string, unknown>
    const rawServers = Array.isArray(root.servers) ? root.servers.length : 0
    const rawServices = Array.isArray(root.services) ? root.services.length : 0
    const rawDeploys = Array.isArray(root.deploys) ? root.deploys.length : 0

    const normalized = parseServices(root)
    const droppedServers = Math.max(0, rawServers - normalized.servers.length)
    const droppedServices = Math.max(0, rawServices - normalized.services.length)
    const droppedDeploys = Math.max(0, rawDeploys - normalized.deploys.length)

    const warnings: string[] = []
    if (!Array.isArray(root.servers)) warnings.push('servers_missing_or_invalid')
    if (!Array.isArray(root.services)) warnings.push('services_missing_or_invalid')
    if (!Array.isArray(root.deploys)) warnings.push('deploys_missing_or_invalid')
    if (droppedServers > 0) warnings.push(`dropped_servers:${droppedServers}`)
    if (droppedServices > 0) warnings.push(`dropped_services:${droppedServices}`)
    if (droppedDeploys > 0) warnings.push(`dropped_deploys:${droppedDeploys}`)

    const payload = await this.save(normalized, {
      expectedVersion: opts.expectedVersion,
      source: opts.source ?? 'import',
      note: opts.note ?? `import(${normalized.servers.length}/${normalized.services.length}/${normalized.deploys.length})`,
    })

    const diagnostics: ServicesImportDiagnostics = {
      rawServers,
      rawServices,
      rawDeploys,
      keptServers: normalized.servers.length,
      keptServices: normalized.services.length,
      keptDeploys: normalized.deploys.length,
      droppedServers,
      droppedServices,
      droppedDeploys,
      warnings,
    }
    return { payload, diagnostics }
  }
}
