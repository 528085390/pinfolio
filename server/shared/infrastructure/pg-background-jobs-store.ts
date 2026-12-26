import type { BackgroundJobRecord, BackgroundJobsStore, BackgroundJobStatus } from '../domain/scheduler.js'
import type { QueryExecutor } from '../domain/unit-of-work.js'

function toIsoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value.toISOString()
  const s = String(value)
  return s ? s : null
}

function parseMeta(value: unknown): Record<string, unknown> {
  if (!value) return {}
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value)
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
    } catch {
      return {}
    }
  }
  return typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

type DbBackgroundJobRow = {
  job_name: string
  status: string
  lease_owner: string | null
  lease_expires_at: Date | string | null
  last_started_at: Date | string | null
  last_finished_at: Date | string | null
  last_error: string | null
  meta: unknown
}

/**
 * PostgreSQL 17 后台作业运行态持久化实现（background_jobs 表）。
 */
export class PgBackgroundJobsStore implements BackgroundJobsStore {
  constructor(private readonly db: QueryExecutor) {}

  async upsert(record: BackgroundJobRecord): Promise<void> {
    await this.db.query(
      `INSERT INTO background_jobs (
         job_name, status, lease_owner, lease_expires_at,
         last_started_at, last_finished_at, last_error, meta
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
       ON CONFLICT (job_name) DO UPDATE SET
         status = EXCLUDED.status,
         lease_owner = EXCLUDED.lease_owner,
         lease_expires_at = EXCLUDED.lease_expires_at,
         last_started_at = EXCLUDED.last_started_at,
         last_finished_at = EXCLUDED.last_finished_at,
         last_error = EXCLUDED.last_error,
         meta = EXCLUDED.meta`,
      [
        record.jobName,
        record.status,
        record.leaseOwner ?? null,
        record.leaseExpiresAt ?? null,
        record.lastStartedAt,
        record.lastFinishedAt,
        record.lastError,
        JSON.stringify(record.meta ?? {}),
      ],
    )
  }

  async listAll(): Promise<BackgroundJobRecord[]> {
    const res = await this.db.query<DbBackgroundJobRow>(
      'SELECT * FROM background_jobs ORDER BY job_name ASC',
    )
    return res.rows.map((r) => ({
      jobName: String(r.job_name),
      status: String(r.status) as BackgroundJobStatus,
      leaseOwner: r.lease_owner ?? null,
      leaseExpiresAt: toIsoOrNull(r.lease_expires_at),
      lastStartedAt: toIsoOrNull(r.last_started_at),
      lastFinishedAt: toIsoOrNull(r.last_finished_at),
      lastError: r.last_error ?? null,
      meta: parseMeta(r.meta),
    }))
  }
}
