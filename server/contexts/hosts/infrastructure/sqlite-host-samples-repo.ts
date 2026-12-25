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

  latestSamples(): Map<string, StoredSample> {
    const rows = this.db.prepare(
      'SELECT h.host, h.ts, h.data, h.received_at FROM host_metrics h ' +
        'JOIN (SELECT host, MAX(ts) AS mts FROM host_metrics GROUP BY host) m ' +
        'ON h.host = m.host AND h.ts = m.mts',
    ).all() as unknown as StoredSample[]
    const map = new Map<string, StoredSample>()
    for (const r of rows) {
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
