import type { Incident } from '../../../../shared/incidents.js'
import type { IncidentQuery } from '../domain/incident.js'
import { incidentEvents, type IncidentBeat, type WatchChange } from '../domain/incident.js'

// 同一观测项按已提交的心跳 ID 顺序消费。扫描也能补上进程退出前未完成的回调。
export const pendingMonitors = `SELECT m.id FROM monitors m
  LEFT JOIN incident_cursor c ON c.monitor_id = m.id
  LEFT JOIN push_watch w ON w.monitor_id = m.id
  WHERE EXISTS (SELECT 1 FROM heartbeats h WHERE h.monitor_id = m.id AND h.id > COALESCE(c.heartbeat_id, 0))
  OR (m.active AND w.missing_since IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM incidents i WHERE i.monitor_id = m.id AND i.kind = 'missing' AND i.ended_at IS NULL))
  ORDER BY m.id`

export const pendingBeats = `SELECT id, status, time FROM heartbeats WHERE monitor_id = ?
  AND id > COALESCE((SELECT heartbeat_id FROM incident_cursor WHERE monitor_id = ?), 0) ORDER BY id`

export function pgParams(sql: string) {
  let n = 0
  return sql.replace(/\?/g, () => '$' + ++n)
}

type Statement = [string, (string | number)[]]

export function* projectIncidents(id: number, active: boolean, beats: readonly IncidentBeat[],
  missing: string | Date | null, change?: WatchChange): Generator<Statement> {
  for (const event of incidentEvents(active, beats, missing, change)) {
    if (event.end) {
      yield [`UPDATE incidents SET ended_at = ?, end_reason = ? WHERE monitor_id = ?
        AND ended_at IS NULL${event.kind ? ' AND kind = ?' : ''}`,
        [event.at, event.end, id, ...(event.kind ? [event.kind] : [])]]
    } else {
      // 同一轮断报只能记一次。真实 DOWN 才累加次数。
      const conflict = event.kind === 'missing' ? 'NOTHING'
        : 'UPDATE SET occurrences = incidents.occurrences + 1, last_at = excluded.last_at'
      yield [`INSERT INTO incidents(monitor_id,kind,opened_at,last_at) VALUES (?,?,?,?)
        ON CONFLICT (monitor_id,kind) WHERE ended_at IS NULL DO ${conflict}`,
        [id, event.kind, event.at, event.at]]
    }
  }
  if (beats.length) {
    yield [`INSERT INTO incident_cursor(monitor_id,heartbeat_id) VALUES (?,?)
      ON CONFLICT (monitor_id) DO UPDATE SET heartbeat_id = excluded.heartbeat_id`, [id, beats.at(-1)!.id]]
  }
}

export function listSql(query: IncidentQuery): Statement {
  const where: string[] = []
  const args: number[] = []
  if (query.state !== 'all') where.push(query.state === 'open' ? 'ended_at IS NULL' : 'ended_at IS NOT NULL')
  if (query.monitorId) { where.push('monitor_id = ?'); args.push(query.monitorId) }
  if (query.cursor) { where.push('id < ?'); args.push(query.cursor) }
  const filter = where.length ? ' WHERE ' + where.join(' AND ') : ''
  return ['SELECT * FROM incidents' + filter + ' ORDER BY id DESC LIMIT ?', [...args, query.limit]]
}

export const detailSql = `SELECT i.*, n.content FROM incidents i
  LEFT JOIN notes n ON n.id = i.note_id WHERE i.id = ?`

export function incidentRow(row: Record<string, unknown>): Incident {
  const iso = (at: unknown) => at instanceof Date ? at.toISOString() : String(at)
  return {
    id: Number(row.id), monitorId: Number(row.monitor_id), kind: row.kind as Incident['kind'],
    state: row.ended_at == null ? 'open' : 'closed',
    openedAt: iso(row.opened_at), lastAt: iso(row.last_at), occurrences: Number(row.occurrences),
    endedAt: row.ended_at == null ? null : iso(row.ended_at), endReason: row.end_reason as Incident['endReason'],
    noteId: row.note_id == null ? null : Number(row.note_id),
  }
}
