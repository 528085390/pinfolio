import { ConflictError, ValidationError } from '../../../shared/domain/errors.js'
import { t } from '../../../i18n.js'
import { daysFrom, shanghaiDay, validDay } from '../domain/expiry.js'
import { checkReplay, command, parameters, workbench, type Input, type RenewalStore } from '../domain/renewals.js'

export class Renewals {
  constructor(private store: RenewalStore, private writeNote: (assetId: number, content: string) => number,
    private digest: (value: string) => string) {}

  list({ bucket = 'all', limit = '50', offset = '0' }: Record<string, string>) {
    return workbench(this.store.candidates(), shanghaiDay(), bucket, Number(limit), Number(offset))
  }

  history(id: number) { return this.store.history(id) }

  reminder(id: number, input: Input) {
    return this.store.transaction(() => {
      const today = shanghaiDay()
      const due = this.store.current(id)
      if (!validDay(due) || daysFrom(due, today)! > 30 || (input.expectedDue !== undefined && due !== input.expectedDue))
        throw new ConflictError(t('资产到期日已变化，请刷新'))
      if (input.shown === true) return { shown: this.store.mark(id, due, today) }
      const until = input.snoozeUntil
      if (until !== null && (!validDay(until) || until <= today))
        throw new ValidationError(t('请选择以后的提醒日期'))
      this.store.snooze(id, due, until)
      return { snoozeUntil: until }
    })
  }

  register(id: number, input: Input) {
    return this.store.transaction(() => {
      const previous = typeof input.requestId === 'string' ? this.store.lookup(input.requestId) : undefined
      const params = parameters(id, input)
      const hash = this.digest(JSON.stringify(params))
      if (previous) {
        const { hash: saved, ...record } = previous
        checkReplay(saved, hash)
        return record
      }
      const cmd = command(params)
      const name = this.store.advance(id, cmd.expectedDue, cmd.newDue)
      if (name === undefined) throw new ConflictError(t('资产到期日已变化，请刷新'))
      const renewal = this.store.insert(cmd, name, shanghaiDay(), hash)
      this.store.clear(id, cmd.expectedDue)
      if (cmd.noteContent) this.store.link(renewal, this.writeNote(id, cmd.noteContent))
      const { hash: _, ...record } = this.store.lookup(cmd.requestId)!
      return record
    })
  }
}
