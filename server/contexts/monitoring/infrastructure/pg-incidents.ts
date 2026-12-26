import type { QueryExecutor, UnitOfWork } from '../../../shared/domain/unit-of-work.js'
import type { IncidentQuery, IncidentRepository } from '../domain/incident.js'
import { unsafeDraft } from '../application/incidents.js'
import { detailSql, incidentRow, listSql, pgParams } from './incident-statements.js'

export class PgIncidents implements IncidentRepository {
  constructor(private db: QueryExecutor & UnitOfWork, private writeNote: (content: string) => Promise<number>) {}

  async list(query: IncidentQuery) {
    const [sql, args] = listSql(query)
    return (await this.db.query(pgParams(sql), args)).rows.map(incidentRow)
  }

  async detail(id: number) {
    const row = (await this.db.query(pgParams(detailSql), [id])).rows[0]
    return row ? { ...incidentRow(row), content: row.content as string | null } : null
  }

  confirm(id: number, content: string) {
    return this.db.withTransaction(async tx => {
      const row = (await tx.query('SELECT monitor_id, note_id FROM incidents WHERE id=$1 FOR UPDATE', [id])).rows[0]
      if (!row) return null
      if (row.note_id) return Number(row.note_id)
      const raw = await tx.query(`SELECT 1 FROM heartbeats WHERE monitor_id=$1 AND trim(msg) <> ''
        AND (lower(trim(msg)) = lower($2) OR (length(trim(msg)) >= 4 AND strpos(lower($2),lower(trim(msg))) > 0))
        LIMIT 1`, [row.monitor_id, content])
      if (raw.rows.length) throw unsafeDraft()
      const noteId = await this.writeNote(content)
      await tx.query('UPDATE incidents SET note_id=$1 WHERE id=$2', [noteId, id])
      return noteId
    })
  }
}
