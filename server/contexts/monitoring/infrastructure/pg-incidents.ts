import type { QueryExecutor, QueryResult, UnitOfWork } from '../../../shared/domain/unit-of-work.js'
import type { IncidentQuery, IncidentRepository } from '../domain/incident.js'
import { heartbeatGuard } from '../domain/review-draft.js'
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
      const check = heartbeatGuard(content)
      // 分页覆盖全部留存消息，限制单次读入量。自增 ID 降序避免扫描期间追逐新写入。
      let before: string | null = null
      for (;;) {
        const page: QueryResult<{ id: string; msg: string }> = await tx.query(`SELECT id, msg FROM heartbeats
          WHERE monitor_id=$1 AND msg <> '' AND ($2::bigint IS NULL OR id < $2)
          ORDER BY id DESC LIMIT 512`, [row.monitor_id, before])
        for (const msg of new Set(page.rows.map(r => r.msg))) check(msg)
        if (page.rows.length < 512) break
        before = page.rows.at(-1)!.id
      }
      const noteId = await this.writeNote(content)
      await tx.query('UPDATE incidents SET note_id=$1 WHERE id=$2', [noteId, id])
      return noteId
    })
  }
}
