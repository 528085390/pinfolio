import type { QueryExecutor, UnitOfWork } from '../../../shared/domain/unit-of-work.js'
import type { Candidate, Renewal, RenewalStore, command } from '../domain/renewals.js'

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString()
  return String(value)
}

function toIsoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null
  return toIso(value)
}

function mapRenewalRow(row: any): Renewal {
  return {
    id: Number(row.id),
    assetId: row.asset_id == null ? null : Number(row.asset_id),
    assetName: String(row.asset_name),
    oldDue: String(row.old_due),
    newDue: String(row.new_due),
    amountMinor: row.amount_minor == null ? null : Number(row.amount_minor),
    currency: row.currency == null ? null : String(row.currency),
    paidAt: String(row.paid_at),
    noteId: row.note_id == null ? null : Number(row.note_id),
    requestId: String(row.request_id),
    createdAt: toIso(row.created_at),
  }
}

const SELECT_FIELDS = `
  id, asset_id, asset_name, old_due, new_due,
  amount_minor, currency, paid_at, note_id, request_id, created_at
`

/**
 * PostgreSQL 17 F1 续费与提醒仓储适配器。
 * 事务通过注入的 UnitOfWork（PgUnitOfWork）驱动，自动复用 AsyncLocalStorage 事务连接与 SAVEPOINT。
 */
export class PgRenewalsRepository implements RenewalStore {
  constructor(
    private readonly db: QueryExecutor,
    private readonly uow: UnitOfWork,
  ) {}

  transaction<T>(fn: () => Promise<T>): Promise<T> {
    return this.uow.withTransaction(() => fn())
  }

  async candidates(): Promise<Candidate[]> {
    const res = await this.db.query<any>(
      `SELECT a.id, a.name, a.expires_at AS due, a.price, a.currency,
              r.shown_at AS "shownAt", r.snooze_until AS "snoozeUntil"
       FROM assets a
       LEFT JOIN renewal_reminders r ON r.asset_id = a.id AND r.due = a.expires_at
       WHERE a.status <> 'retired' AND a.expires_at IS NOT NULL AND a.expires_at <> ''
       ORDER BY a.expires_at, a.id`,
    )
    return res.rows.map((r) => ({
      id: Number(r.id),
      name: String(r.name),
      due: String(r.due),
      price: r.price === null || r.price === undefined ? null : Number(r.price),
      currency: String(r.currency ?? ''),
      shownAt: toIsoOrNull(r.shownAt),
      snoozeUntil: r.snoozeUntil == null ? null : String(r.snoozeUntil),
    }))
  }

  async current(id: number): Promise<string | undefined> {
    const res = await this.db.query<{ due: string | null }>(
      `SELECT expires_at AS due
       FROM assets
       WHERE id = $1 AND status <> 'retired'`,
      [id],
    )
    const due = res.rows[0]?.due
    return due == null ? undefined : String(due)
  }

  async history(id: number): Promise<Renewal[]> {
    const res = await this.db.query<any>(
      `SELECT ${SELECT_FIELDS}
       FROM asset_renewals
       WHERE asset_id = $1
       ORDER BY paid_at DESC, id DESC`,
      [id],
    )
    return res.rows.map(mapRenewalRow)
  }

  async lookup(key: string): Promise<(Renewal & { hash: string }) | undefined> {
    const res = await this.db.query<any>(
      `SELECT ${SELECT_FIELDS}, request_hash
       FROM asset_renewals
       WHERE request_id = $1`,
      [key],
    )
    const row = res.rows[0]
    if (!row) return undefined
    return { ...mapRenewalRow(row), hash: String(row.request_hash ?? '') }
  }

  async advance(id: number, due: string, next: string): Promise<string | undefined> {
    const res = await this.db.query<{ name: string }>(
      `UPDATE assets
       SET expires_at = $1, deadline_revision = deadline_revision + 1, updated_at = $2
       WHERE id = $3 AND expires_at = $4 AND status <> 'retired'
       RETURNING name`,
      [next, new Date().toISOString(), id, due],
    )
    const row = res.rows[0]
    return row ? String(row.name) : undefined
  }

  async insert(
    cmd: ReturnType<typeof command>,
    name: string,
    today: string,
    hash: string,
  ): Promise<number> {
    const res = await this.db.query<{ id: string | number }>(
      `INSERT INTO asset_renewals (
         asset_id, asset_name, old_due, new_due, amount_minor, currency,
         paid_at, request_id, created_at, request_hash
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       RETURNING id`,
      [
        cmd.assetId,
        name,
        cmd.expectedDue,
        cmd.newDue,
        cmd.amountMinor,
        cmd.currency,
        cmd.paidAt ?? today,
        cmd.requestId,
        new Date().toISOString(),
        hash,
      ],
    )
    return Number(res.rows[0].id)
  }

  async link(id: number, note: number): Promise<void> {
    await this.db.query('UPDATE asset_renewals SET note_id = $1 WHERE id = $2', [note, id])
  }

  async clear(id: number, due: string): Promise<void> {
    await this.db.query('DELETE FROM renewal_reminders WHERE asset_id = $1 AND due = $2', [id, due])
  }

  async mark(id: number, due: string, today: string): Promise<boolean> {
    const res = await this.db.query(
      `INSERT INTO renewal_reminders (asset_id, due, shown_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (asset_id, due) DO UPDATE
       SET shown_at = EXCLUDED.shown_at, snooze_until = NULL
       WHERE renewal_reminders.shown_at IS NULL
         AND (renewal_reminders.snooze_until IS NULL OR renewal_reminders.snooze_until <= $4)`,
      [id, due, new Date().toISOString(), today],
    )
    return (res.rowCount ?? 0) === 1
  }

  async snooze(id: number, due: string, until: string | null): Promise<void> {
    await this.db.query(
      `INSERT INTO renewal_reminders (asset_id, due, snooze_until)
       VALUES ($1, $2, $3)
       ON CONFLICT (asset_id, due) DO UPDATE
       SET shown_at = NULL, snooze_until = EXCLUDED.snooze_until`,
      [id, due, until],
    )
  }
}
