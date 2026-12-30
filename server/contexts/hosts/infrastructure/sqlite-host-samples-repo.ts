import type { DatabaseSync } from 'node:sqlite'
import { nowIso } from '../../../db.js'
import type { HostSamplesRepository, StoredSample } from '../domain/repositories.js'

export class SqliteHostSamplesRepository implements HostSamplesRepository {
  constructor(private readonly db: DatabaseSync) {}

  saveSample(host: string, ts: number, data: any): void {
    this.db.prepare(
      'INSERT OR REPLACE INTO host_metrics (host, ts, data, received_at) VALUES (?, ?, ?, ?)',
    ).run(host, ts, JSON.stringify(data), nowIso())
  }

  /** 递归 CTE 松散索引扫描枚举 host，再逐 host 命中 (host, ts DESC) 索引取最新一条样本，避免全表/全索引扫描排序。 */
  latestSamples(): Map<string, StoredSample> {
    const hostRows = this.db.prepare(
      'WITH RECURSIVE hosts(host) AS (' +
        '  SELECT * FROM (SELECT host FROM host_metrics ORDER BY host ASC LIMIT 1)' +
        '  UNION ALL' +
        '  SELECT (SELECT h2.host FROM host_metrics h2 WHERE h2.host > hosts.host ORDER BY h2.host ASC LIMIT 1)' +
        '  FROM hosts WHERE hosts.host IS NOT NULL' +
        ') SELECT host FROM hosts WHERE host IS NOT NULL',
    ).all() as Array<{ host: string }>
    const map = new Map<string, StoredSample>()
    if (hostRows.length === 0) return map
    const stmt = this.db.prepare(
      'SELECT host, ts, data, received_at FROM host_metrics WHERE host = ? ORDER BY ts DESC LIMIT 1',
    )
    for (const { host } of hostRows) {
      const r = stmt.get(host) as unknown as StoredSample | undefined
      if (!r) continue
      try {
        map.set(r.host, { ...r, data: JSON.parse(r.data) })
      } catch {
        // 忽略坏行
      }
    }
    return map
  }

  seriesSince(host: string, sinceTs: number): [number, number, number][] {
    const rows = this.db.prepare(
      'SELECT ts, data FROM host_metrics WHERE host = ? AND ts >= ? ORDER BY ts ASC',
    ).all(host, sinceTs) as Array<{ ts: number; data: string }>
    const out: [number, number, number][] = []
    for (const r of rows) {
      try {
        const d = JSON.parse(r.data)
        out.push([r.ts, Number(d?.cpu_pct ?? 0), Number(d?.mem?.used_pct ?? 0)])
      } catch {
        // 忽略坏行
      }
    }
    return out
  }

  pruneOld(days = 30): number {
    const cutoff = Math.floor(Date.now() / 1000) - days * 86400
    return Number(this.db.prepare('DELETE FROM host_metrics WHERE ts < ?').run(cutoff).changes)
  }

  deleteSamples(host: string): number {
    return Number(this.db.prepare('DELETE FROM host_metrics WHERE host = ?').run(host).changes)
  }

  sampleCount(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM host_metrics').get() as any)?.n ?? 0
  }
}
