import type { QueryExecutor } from '../../../shared/domain/unit-of-work.js'
import type { HostSamplesRepository, StoredSample } from '../domain/repositories.js'

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString()
  return String(value ?? '')
}

function parseJsonb(value: unknown): any {
  if (value === null || value === undefined) return {}
  if (typeof value === 'string') {
    try {
      return JSON.parse(value)
    } catch {
      return {}
    }
  }
  return value
}

/**
 * PostgreSQL 17 主机指标仓储适配器（host_metrics）。
 * - latestSamples 使用单条 DISTINCT ON (host) ... ORDER BY host ASC, ts DESC；
 * - seriesSince 命中 idx_host_metrics_host_ts (host, ts DESC) 索引；
 * - JSONB 规范读写，BIGINT/COUNT(*) 显式转 Number。
 */
export class PgHostsRepository implements HostSamplesRepository {
  constructor(private readonly db: QueryExecutor) {}

  async saveSample(host: string, ts: number, data: any): Promise<void> {
    const receivedAt = new Date().toISOString()
    await this.db.query(
      `INSERT INTO host_metrics (host, ts, data, received_at)
       VALUES ($1, $2, $3::jsonb, $4)
       ON CONFLICT (host, ts) DO UPDATE SET
         data = EXCLUDED.data,
         received_at = EXCLUDED.received_at`,
      [host, Math.floor(ts), JSON.stringify(data ?? {}), receivedAt],
    )
  }

  async saveSamplesBatch(samples: Array<{ host: string; ts: number; data: any }>): Promise<void> {
    const receivedAt = new Date().toISOString()
    for (const s of samples) {
      await this.db.query(
        `INSERT INTO host_metrics (host, ts, data, received_at)
         VALUES ($1, $2, $3::jsonb, $4)
         ON CONFLICT (host, ts) DO UPDATE SET
           data = EXCLUDED.data,
           received_at = EXCLUDED.received_at`,
        [s.host, Math.floor(s.ts), JSON.stringify(s.data ?? {}), receivedAt],
      )
    }
  }

  /** 单条 DISTINCT ON (host) 批量读取各主机最新一条样本。 */
  async latestSamples(): Promise<Map<string, StoredSample>> {
    const res = await this.db.query<{
      host: string
      ts: string | number
      data: unknown
      received_at: Date | string
    }>(
      `SELECT DISTINCT ON (host) host, ts, data, received_at
       FROM host_metrics
       ORDER BY host ASC, ts DESC`,
    )
    const map = new Map<string, StoredSample>()
    for (const r of res.rows) {
      map.set(r.host, {
        host: r.host,
        ts: Number(r.ts),
        data: parseJsonb(r.data),
        received_at: toIso(r.received_at),
      })
    }
    return map
  }

  async seriesSince(host: string, sinceTs: number): Promise<[number, number, number][]> {
    const res = await this.db.query<{ ts: string | number; data: unknown }>(
      `SELECT ts, data
       FROM host_metrics
       WHERE host = $1 AND ts >= $2
       ORDER BY ts ASC`,
      [host, Math.floor(sinceTs)],
    )
    const out: [number, number, number][] = []
    for (const r of res.rows) {
      const d = parseJsonb(r.data)
      out.push([Number(r.ts), Number(d?.cpu_pct ?? 0), Number(d?.mem?.used_pct ?? 0)])
    }
    return out
  }

  async pruneOld(days = 30): Promise<number> {
    const cutoff = Math.floor(Date.now() / 1000) - days * 86400
    const res = await this.db.query('DELETE FROM host_metrics WHERE ts < $1', [cutoff])
    return res.rowCount ?? 0
  }

  async deleteSamples(host: string): Promise<number> {
    const res = await this.db.query('DELETE FROM host_metrics WHERE host = $1', [host])
    return res.rowCount ?? 0
  }

  async sampleCount(): Promise<number> {
    const res = await this.db.query<{ n: string | number }>('SELECT COUNT(*) AS n FROM host_metrics')
    return Number(res.rows[0]?.n ?? 0)
  }
}
