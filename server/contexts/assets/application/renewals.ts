import { ConflictError, ValidationError } from '../../../shared/domain/errors.js'
import { t } from '../../../i18n.js'
import { daysFrom, shanghaiDay, validDay } from '../domain/expiry.js'
import {
  checkReplay,
  command,
  parameters,
  workbench,
  type Input,
  type Renewal,
  type RenewalStore,
} from '../domain/renewals.js'

function isUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const code = (err as { code?: unknown }).code
  if (code === '23505') return true
  const msg = (err as { message?: unknown }).message
  return typeof msg === 'string' && /UNIQUE constraint failed/i.test(msg)
}

function stripHash(record: Renewal & { hash: string }): Renewal {
  const { hash: _, ...clean } = record
  return clean
}

export class Renewals {
  constructor(
    private store: RenewalStore,
    private writeNote: (assetId: number, content: string) => number | Promise<number>,
    private digest: (value: string) => string,
  ) {}

  async list({ bucket = 'all', limit = '50', offset = '0' }: Record<string, string>) {
    return workbench(await this.store.candidates(), shanghaiDay(), bucket, Number(limit), Number(offset))
  }

  async history(id: number) {
    return this.store.history(id)
  }

  async reminder(id: number, input: Input) {
    return this.store.transaction(async () => {
      const today = shanghaiDay()
      const due = await this.store.current(id)
      if (!validDay(due) || daysFrom(due, today)! > 30 || (input.expectedDue !== undefined && due !== input.expectedDue)) {
        throw new ConflictError(t('资产到期日已变化，请刷新'))
      }
      if (input.shown === true) return { shown: await this.store.mark(id, due, today) }
      const until = input.snoozeUntil
      if (until !== null && (!validDay(until) || until <= today)) {
        throw new ValidationError(t('请选择以后的提醒日期'))
      }
      await this.store.snooze(id, due, until)
      return { snoozeUntil: until }
    })
  }

  async register(id: number, input: Input): Promise<Renewal> {
    const params = parameters(id, input)
    const hash = this.digest(JSON.stringify(params))

    try {
      return await this.store.transaction(async () => {
        const previous = typeof input.requestId === 'string'
          ? await this.store.lookup(input.requestId)
          : undefined
        if (previous) {
          checkReplay(previous.hash, hash)
          return stripHash(previous)
        }
        const cmd = command(params)
        const name = await this.store.advance(id, cmd.expectedDue, cmd.newDue)
        if (name === undefined) {
          // 并发请求在等待资产行锁期间，胜出请求可能已提交同一 request_id：回查收敛而非误报到期日变化
          const concurrent = await this.store.lookup(cmd.requestId)
          if (concurrent) {
            checkReplay(concurrent.hash, hash)
            return stripHash(concurrent)
          }
          throw new ConflictError(t('资产到期日已变化，请刷新'))
        }
        const renewal = await this.store.insert(cmd, name, shanghaiDay(), hash)
        await this.store.clear(id, cmd.expectedDue)
        if (cmd.noteContent) {
          const noteId = await this.writeNote(id, cmd.noteContent)
          await this.store.link(renewal, noteId)
        }
        const saved = await this.store.lookup(cmd.requestId)
        return stripHash(saved!)
      })
    } catch (err) {
      // PG 并发相同 idempotency key 触发 23505 唯一约束冲突：事务已回滚，安全回查收敛绝不返回 500
      if (isUniqueViolation(err) && typeof input.requestId === 'string' && input.requestId.trim()) {
        const existing = await this.store.lookup(input.requestId)
        if (existing) {
          checkReplay(existing.hash, hash)
          return stripHash(existing)
        }
      }
      throw err
    }
  }
}
