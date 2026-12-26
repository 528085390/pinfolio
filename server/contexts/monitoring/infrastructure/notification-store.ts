import { randomUUID } from 'node:crypto'
import type { Channel, Delivery } from '../../../../shared/notifications.js'
import type { Config, NotificationStore } from '../domain/notifications.js'

type Row = Record<string, unknown>
type Query = (sql: string, args: (string | number | null)[]) => Promise<readonly Row[]>
function channel(r: Row): Channel {
  return { id: Number(r.id), kind: r.kind as Channel['kind'], enabled: !!r.enabled,
    events: String(r.events).split(',').filter(Boolean) as Channel['events'],
    gap: Number(r.gap), retries: Number(r.retries), timeout: Number(r.timeout) }
}
function delivery(r: Row): Delivery {
  return { id: Number(r.id), channelId: Number(r.channel_id), event: r.event as Delivery['event'],
    monitorId: r.monitor_id == null ? null : Number(r.monitor_id), attempts: Number(r.attempts),
    status: r.status as Delivery['status'], started: r.started == null ? null : Number(r.started),
    due: Number(r.due), lastError: r.last_error === 'timeout' ? 'timeout' : r.last_error ? 'delivery_failed' : null }
}

export class SqlNotifications implements NotificationStore {
  constructor(private query: Query) {}
  async list() {
    return (await this.query('SELECT * FROM notification_channels ORDER BY id', [])).map(channel)
  }
  async save(c: Config, target?: string, id?: number) {
    const args = [Number(c.enabled), ',' + c.events.join(',') + ',', c.gap, c.retries, c.timeout, target ?? null, c.kind]
    const [row] = id
      ? await this.query(`UPDATE notification_channels SET enabled=?, events=?, gap=?, retries=?, timeout=?,
          target=COALESCE(?,target) WHERE kind=? AND id=? RETURNING *`, [...args, id])
      : await this.query(`INSERT INTO notification_channels(enabled,events,gap,retries,timeout,target,kind)
          VALUES (?,?,?,?,?,?,?) RETURNING *`, args)
    return row ? channel(row) : null
  }
  async toggle(id: number, enabled: boolean) {
    const [row] = await this.query('UPDATE notification_channels SET enabled=? WHERE id=? RETURNING *',
      [Number(enabled), id])
    return row ? channel(row) : null
  }
  async remove(id: number) {
    return !!(await this.query('DELETE FROM notification_channels WHERE id=? RETURNING id', [id])).length
  }
  async test(id: number) {
    const [row] = await this.query(`INSERT INTO notification_deliveries(channel_id,event,dedup)
      SELECT id,'test',? FROM notification_channels WHERE id=? AND enabled=1 RETURNING *`, [randomUUID(), id])
    return row ? delivery(row) : null
  }
  async history(before: number, limit: number) {
    return (await this.query('SELECT * FROM notification_deliveries WHERE id < ? ORDER BY id DESC LIMIT ?',
      [before, limit])).map(delivery)
  }

  async claim(now: number) {
    // 各渠道按入队顺序领取。PG 行锁竞争后会重新检查外层条件。
    // 租约长于最大投递超时，进程中断后允许重新领取。
    const [row] = await this.query(`UPDATE notification_deliveries
      SET status='sending', attempts=attempts+1, started=?, due=?
      WHERE id=(
        SELECT d.id FROM notification_deliveries d JOIN notification_channels c ON c.id=d.channel_id
        WHERE c.enabled=1 AND d.status IN ('pending','sending') AND d.due<=?
        AND NOT EXISTS (SELECT 1 FROM notification_deliveries p WHERE p.channel_id=d.channel_id
          AND p.id<d.id AND p.status IN ('pending','sending'))
        AND NOT EXISTS (SELECT 1 FROM notification_deliveries p WHERE p.channel_id=d.channel_id
          AND p.started > CAST(? AS BIGINT)-c.gap*1000)
        ORDER BY d.id LIMIT 1
      ) AND status IN ('pending','sending') AND due<=? RETURNING *`, [now, now+60000, now, now, now])
    if (!row) return null
    const d = delivery(row)
    const [c] = await this.query('SELECT * FROM notification_channels WHERE id=?', [d.channelId])
    if (!c) return null
    if (!c.enabled) {
      await this.release(d)
      return null
    }
    return { channel: channel(c), ciphertext: String(c.target), delivery: d,
      message: { event: d.event, monitorId: d.monitorId, key: d.channelId + ':' + row.dedup } }
  }

  async release(d: Delivery) {
    // 只归还当前租约。撤销本次开始时间，避免停机占用渠道最小间隔。
    await this.query(`UPDATE notification_deliveries
      SET status='pending', attempts=attempts-1, started=NULL, due=0, last_error=NULL
      WHERE id=? AND status='sending' AND attempts=? AND started=? RETURNING id`,
      [d.id, d.attempts, d.started])
  }

  async finish(d: Delivery, status: Delivery['status'], due: number, error: string | null) {
    await this.query(`UPDATE notification_deliveries SET status=?,due=?,last_error=?
      WHERE id=? AND status='sending' AND attempts=? AND started=? RETURNING id`,
      [status, due, error, d.id, d.attempts, d.started])
  }
}
