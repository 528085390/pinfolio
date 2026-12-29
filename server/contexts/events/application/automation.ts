import type { Rule, Spec, Fact } from '../../../../shared/automation.js'
import { positive, type Row } from '../domain/event.js'
import { evaluate, fields, fixture, invalid, parseSpec } from '../domain/automation.js'

export type Audit = { requestId: string; keyHash?: string; inputHash?: string }
export type Change = 'create' | 'edit' | 'enable' | 'disable'
export interface AutomationStore {
  list(): Promise<(Rule & { lastRun: string | null; lastError: string | null })[]>
  get(id: number): Promise<Rule>
  save(change: Change, id: number, version: number, spec: Spec | undefined, audit: Audit): Promise<Rule>
  fact(id: number): Promise<Fact>
}

export class Automation {
  constructor(private store: AutomationStore, private sign: (kind: 'key' | 'input', value: string) => string) {}

  async list() {
    return { items: await this.store.list(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }
  }

  get(id: string) { return this.store.get(positive(id)) }

  save(change: Change, target: string, input: Row, requestId: string, key?: string) {
    const id = change === 'create' ? 0 : positive(target)
    const { version: raw, ...rest } = input
    if (!id && raw !== undefined) invalid()
    const version = id ? positive(raw) : 0
    const spec = change === 'create' || change === 'edit' ? parseSpec(rest) : undefined
    if (!spec) fields(rest, [])
    const audit: Audit = { requestId }
    if (key !== undefined) {
      if (!/^[a-zA-Z0-9._:-]{1,128}$/.test(key)) invalid()
      audit.keyHash = this.sign('key', key)
      audit.inputHash = this.sign('input', JSON.stringify(['automation', change, id, version, spec]))
    }
    return this.store.save(change, id, version, spec, audit)
  }

  async preview(target: string, input: Row) {
    fields(input, ['eventId', 'fixture'])
    const rule = await this.get(target)
    if (input.fixture === true && input.eventId === undefined) return evaluate(rule, fixture(rule))
    if (input.fixture !== undefined) invalid()
    return evaluate(rule, await this.store.fact(positive(input.eventId)))
  }
}
