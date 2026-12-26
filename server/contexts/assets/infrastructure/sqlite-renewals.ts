import { all, get, nowIso, run, withTransaction } from '../../../db.js'
import type { Candidate, Renewal, RenewalStore, command } from '../domain/renewals.js'

const fields = `id, asset_id assetId, asset_name assetName, old_due oldDue, new_due newDue,
  amount_minor amountMinor, currency, paid_at paidAt, note_id noteId, request_id requestId, created_at createdAt`

export class SqliteRenewals implements RenewalStore {
  transaction = withTransaction

  candidates() {
    return all<Candidate>(`SELECT a.id,a.name,a.expires_at due,a.price,a.currency,
      r.shown_at shownAt,r.snooze_until snoozeUntil FROM assets a
      LEFT JOIN renewal_reminders r ON r.asset_id=a.id AND r.due=a.expires_at
      WHERE a.status!='retired' AND a.expires_at!='' ORDER BY a.expires_at,a.id`)
  }
  current(id: number) {
    return get<{due: string}>("SELECT expires_at due FROM assets WHERE id=? AND status!='retired'", id)?.due
  }
  history(id: number) {
    return all<Renewal>(`SELECT ${fields} FROM asset_renewals WHERE asset_id=? ORDER BY paid_at DESC,id DESC`, id)
  }
  lookup(key: string) {
    return get<Renewal & {hash: string}>(`SELECT ${fields},request_hash hash FROM asset_renewals WHERE request_id=?`, key)
  }
  advance(id: number, due: string, next: string) {
    return get<{name: string}>(`UPDATE assets SET expires_at=?,updated_at=?
      WHERE id=? AND expires_at=? AND status!='retired' RETURNING name`, next, nowIso(), id, due)?.name
  }
  insert(cmd: ReturnType<typeof command>, name: string, today: string, hash: string) {
    return run(`INSERT INTO asset_renewals(asset_id,asset_name,old_due,new_due,amount_minor,currency,
      paid_at,request_id,created_at,request_hash) VALUES (?,?,?,?,?,?,?,?,?,?)`, cmd.assetId, name,
      cmd.expectedDue, cmd.newDue, cmd.amountMinor, cmd.currency, cmd.paidAt ?? today, cmd.requestId, nowIso(), hash).id
  }
  link(id: number, note: number) {
    run('UPDATE asset_renewals SET note_id=? WHERE id=?', note, id)
  }
  clear(id: number, due: string) {
    run('DELETE FROM renewal_reminders WHERE asset_id=? AND due=?', id, due)
  }
  mark(id: number, due: string, today: string) {
    return run(`INSERT INTO renewal_reminders(asset_id,due,shown_at) VALUES (?,?,?)
      ON CONFLICT(asset_id,due) DO UPDATE SET shown_at=excluded.shown_at,snooze_until=NULL
      WHERE shown_at IS NULL AND (snooze_until IS NULL OR snooze_until<=?)`, id, due, nowIso(), today).changes === 1
  }
  snooze(id: number, due: string, until: string | null) {
    run(`INSERT INTO renewal_reminders(asset_id,due,snooze_until) VALUES (?,?,?)
      ON CONFLICT(asset_id,due) DO UPDATE SET shown_at=NULL,snooze_until=excluded.snooze_until`, id, due, until)
  }
}
