import type {
  Rule, RuleListItem, Spec, Fact, Run, RunPage,
  AutomationOptions, ReplayPreview, ReplayResult, TickResult,
} from '../../../../shared/automation.js'
import { positive, type Row } from '../domain/event.js'
import {
  evaluate, fields, fixture, invalid, parseReplayInput, parseRunFilter, parseSpec,
  WORKER_BATCH, WORKER_CONCURRENCY, type RunFilter,
} from '../domain/automation.js'

export type Audit = { requestId: string; keyHash?: string; inputHash?: string }
export type Change = 'create' | 'edit' | 'enable' | 'disable'
export type ClaimedAction = {
  runId: number
  ruleId: number
  eventId: number
  actionId: 'task' | 'suggest' | 'notify'
  operationKey: string
  attempt: number
  snapshot: Run['snapshot']
  startedAt: string
}
export type ActionOutcome =
  | { ok: true; receiptRef: string; note?: string }
  | { ok: false; error: string; permanent?: boolean }

export interface AutomationStore {
  list(): Promise<RuleListItem[]>
  options(): Promise<Omit<AutomationOptions, 'timeZone' | 'workerEnabled'>>
  get(id: number): Promise<Rule>
  save(change: Change, id: number, version: number, spec: Spec | undefined, audit: Audit): Promise<Rule>
  fact(id: number): Promise<Fact>
  runs(ruleId: number, filter: RunFilter): Promise<RunPage>
  retryRun(ruleId: number, runId: number, audit: Audit): Promise<Run>
  cancelRun(ruleId: number, runId: number, audit: Audit): Promise<Run>
  replay(ruleId: number, input: { eventIds: number[]; confirm: boolean; version?: number }, audit: Audit): Promise<ReplayPreview | ReplayResult>
  planOnce(nowMs?: number): Promise<{ planned: number; skipped: number }>
  claimAction(nowMs?: number): Promise<{ claimed: ClaimedAction | null; budgetExhausted: boolean }>
  executeAction(claimed: ClaimedAction, signal?: AbortSignal): Promise<ActionOutcome>
  finishAction(claimed: ClaimedAction, outcome: ActionOutcome, nowMs?: number): Promise<'succeeded' | 'retrying' | 'failed' | 'stale'>
  releaseAction(claimed: ClaimedAction): Promise<void>
}

export class Automation {
  private clock: () => number
  private workerEnabled: boolean
  private concurrency: number
  private maxPerTick: number

  constructor(
    private store: AutomationStore,
    private sign: (kind: 'key' | 'input', value: string) => string,
    opts?: { clock?: () => number; workerEnabled?: boolean; concurrency?: number; maxPerTick?: number },
  ) {
    this.clock = opts?.clock ?? Date.now
    this.workerEnabled = opts?.workerEnabled ?? true
    this.concurrency = Math.max(1, Math.min(4, opts?.concurrency ?? WORKER_CONCURRENCY))
    this.maxPerTick = Math.max(1, opts?.maxPerTick ?? WORKER_BATCH)
  }

  async list() {
    return {
      items: await this.store.list(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      workerEnabled: this.workerEnabled,
    }
  }

  async options(): Promise<AutomationOptions> {
    const base = await this.store.options()
    return {
      ...base,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      workerEnabled: this.workerEnabled,
    }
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

  runs(target: string, query: Record<string, string | undefined>) {
    return this.store.runs(positive(target), parseRunFilter(query))
  }

  retryRun(target: string, runId: string, requestId: string) {
    return this.store.retryRun(positive(target), positive(runId), { requestId })
  }

  cancelRun(target: string, runId: string, requestId: string) {
    return this.store.cancelRun(positive(target), positive(runId), { requestId })
  }

  replay(target: string, input: Row, requestId: string) {
    return this.store.replay(positive(target), parseReplayInput(input), { requestId })
  }

  planOnce(nowMs = this.clock()) {
    return this.store.planOnce(nowMs)
  }

  async drainOnce(signal?: AbortSignal, nowMs = this.clock()): Promise<Omit<TickResult, 'planned' | 'skipped'>> {
    let executed = 0
    let succeeded = 0
    let retrying = 0
    let failed = 0
    let budgetExhausted = false
    let remaining = this.maxPerTick
    let stop = false

    const worker = async () => {
      while (!stop && !signal?.aborted && remaining > 0) {
        remaining--
        const { claimed, budgetExhausted: exhausted } = await this.store.claimAction(nowMs)
        if (exhausted) {
          budgetExhausted = true
          stop = true
          break
        }
        if (!claimed) {
          stop = true
          break
        }
        if (signal?.aborted) {
          await this.store.releaseAction(claimed)
          stop = true
          break
        }
        const outcome = await this.store.executeAction(claimed, signal)
        if (!outcome.ok && outcome.error === 'rule_disabled') {
          await this.store.releaseAction(claimed)
          continue
        }
        if (signal?.aborted && !outcome.ok && outcome.error === 'aborted') {
          await this.store.releaseAction(claimed)
          stop = true
          break
        }
        const finalStatus = await this.store.finishAction(claimed, outcome, this.clock())
        executed++
        if (finalStatus === 'succeeded') succeeded++
        else if (finalStatus === 'retrying') retrying++
        else if (finalStatus === 'failed') failed++
      }
    }

    const workers = Array.from({ length: Math.min(this.concurrency, this.maxPerTick) }, () => worker())
    await Promise.all(workers)
    return { executed, succeeded, retrying, failed, budgetExhausted }
  }

  async tick(signal?: AbortSignal, nowMs = this.clock()): Promise<TickResult> {
    if (signal?.aborted) {
      return { planned: 0, skipped: 0, executed: 0, succeeded: 0, retrying: 0, failed: 0, budgetExhausted: false }
    }
    const plan = await this.store.planOnce(nowMs)
    const drain = await this.drainOnce(signal, nowMs)
    return { ...plan, ...drain }
  }
}
