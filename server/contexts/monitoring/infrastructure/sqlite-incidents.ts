import type { DatabaseSync } from 'node:sqlite'
import type { IncidentQuery, IncidentRepository } from '../domain/incident.js'
import { heartbeatGuard } from '../domain/review-draft.js'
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
        const check = heartbeatGuard(content)
        const messages = this.db.prepare("SELECT DISTINCT msg FROM heartbeats WHERE monitor_id=? AND msg <> ''")
        for (const beat of messages.iterate(row.monitor_id)) check(String(beat.msg))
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
