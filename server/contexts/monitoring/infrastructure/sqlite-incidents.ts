import type { DatabaseSync } from 'node:sqlite'
import type { IncidentQuery, IncidentRepository } from '../domain/incident.js'
import { unsafeDraft } from '../application/incidents.js'
import { detailSql, incidentRow, listSql } from './incident-statements.js'

export class SqliteIncidents implements IncidentRepository {
  constructor(private db: DatabaseSync, private writeNote: (content: string) => number) {}

  list(query: IncidentQuery) {
    const [sql, args] = listSql(query)
    return this.db.prepare(sql).all(...args).map(incidentRow)
  }

  detail(id: number) {
    const row = this.db.prepare(detailSql).get(id)
    return row ? { ...incidentRow(row), content: row.content as string | null } : null
  }

  confirm(id: number, content: string) {
    // 写锁内只做同步操作，其他请求无法进入同一个事务。
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const row = this.db.prepare('SELECT monitor_id, note_id FROM incidents WHERE id=?').get(id)
      let noteId = row?.note_id ? Number(row.note_id) : null
      if (row && !noteId) {
        const raw = this.db.prepare(`SELECT 1 FROM heartbeats WHERE monitor_id=? AND trim(msg) <> ''
          AND (lower(trim(msg)) = lower(?) OR (length(trim(msg)) >= 4 AND instr(lower(?),lower(trim(msg))) > 0))
          LIMIT 1`).get(row.monitor_id, content, content)
        if (raw) throw unsafeDraft()
        noteId = this.writeNote(content)
        this.db.prepare('UPDATE incidents SET note_id=? WHERE id=?').run(noteId, id)
      }
      this.db.exec('COMMIT')
      return noteId
    } catch (err) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw err
    }
  }
}
