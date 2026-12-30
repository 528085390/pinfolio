import type { BackupHistory, BackupState } from '../../../../shared/backup.js'
import type { PgPoolHandle } from '../../../db/pg/pool.js'
import { redactLogText } from '../../../secrets/crypto.js'

// 和事件中心共用持久记录。按启动时间、序号选取各自最新的终态，不从目录推断成功。
export async function pgBackupHistory(pool: PgPoolHandle): Promise<BackupHistory> {
  const { rows } = await pool.query<{
    run_key: string
    status: 'succeeded' | 'failed'
    started_at: Date
    archive_name: string
    error_summary: string
  }>(`
    SELECT * FROM (
      SELECT DISTINCT ON (status) id, run_key, status, started_at, archive_name, error_summary
      FROM backup_runs WHERE status IN ('succeeded', 'failed')
      ORDER BY status, started_at DESC, id DESC
    ) latest ORDER BY started_at DESC, id DESC
  `)
  const states = rows.map((row): BackupState => {
    const common = { at: new Date(row.started_at).toISOString(), runKey: row.run_key }
    return row.status === 'succeeded'
      ? { ...common, ok: true, archiveName: row.archive_name, detail: row.archive_name }
      : { ...common, ok: false, error: redactLogText(row.error_summary) }
  })
  return {
    state: states[0] ?? null,
    lastSuccess: states.find(s => s.ok) ?? null,
    lastFailure: states.find(s => !s.ok) ?? null,
  }
}
