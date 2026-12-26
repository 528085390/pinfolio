import { ConflictError, ValidationError } from '../../../shared/domain/errors.js'
import { t } from '../../../i18n.js'
import { daysFrom, validDay } from './expiry.js'

export type Candidate = {
  id: number, name: string, due: string, price: number | null, currency: string,
  shownAt: string | null, snoozeUntil: string | null
}
export type Bucket = 'overdue' | 'week' | 'month' | 'invalid'
export function bucketFor(days: number | null): Bucket | null {
  if (days === null) return 'invalid'
  return days < 0 ? 'overdue' : days <= 7 ? 'week' : days <= 30 ? 'month' : null
}

export function workbench(rows: Candidate[], today: string, filter: string, limit: number, offset: number) {
  const counts = { overdue: 0, week: 0, month: 0, invalid: 0 }
  if ((filter !== 'all' && !Object.hasOwn(counts, filter)) ||
      !Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset) || offset < 0)
    throw new ValidationError(t('续费筛选参数无效'))
  const items = []
  let total = 0
  const subtotals: Record<string, number> = Object.create(null)
  let missingPrice = 0
  let pending = 0
  for (const row of rows) {
    const days = daysFrom(row.due, today)
    const bucket = bucketFor(days)
    if (!bucket) continue
    counts[bucket]++
    if (filter !== 'all' && bucket !== filter) continue
    const currency = row.currency.trim().toUpperCase()
    if (row.price == null || !currency) missingPrice++
    else subtotals[currency] = (subtotals[currency] ?? 0) + row.price
    const remind = bucket !== 'invalid' && !row.shownAt && (!row.snoozeUntil || row.snoozeUntil <= today)
    if (remind) pending++
    if (total >= offset && items.length < limit) items.push({ ...row, days, bucket, remind })
    total++
  }
  return { today, counts, next30: counts.week + counts.month, subtotals, missingPrice, pending,
    total, items }
}

export type Input = Record<string, unknown>
export function parameters(assetId: number, input: Input) {
  const { requestId, expectedDue, newDue, amountMinor = null, currency = null, paidAt = null, noteContent = null } = input
  return { assetId, requestId, expectedDue, newDue, amountMinor, currency, paidAt, noteContent }
}

export function command(params: ReturnType<typeof parameters>) {
  const { assetId, requestId, expectedDue, newDue, amountMinor, currency, paidAt, noteContent } = params
  if (!Number.isSafeInteger(assetId) || assetId <= 0 || typeof requestId !== 'string' || !requestId.trim() || requestId.length > 128 ||
      !validDay(expectedDue) || !validDay(newDue) || newDue <= expectedDue ||
      (paidAt !== null && !validDay(paidAt)) ||
      (amountMinor !== null && (typeof amountMinor !== 'number' || !Number.isSafeInteger(amountMinor) || amountMinor < 0 || !currency)) ||
      (currency !== null && (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency))) ||
      (noteContent !== null && (typeof noteContent !== 'string' || !noteContent.trim())))
    throw new ValidationError(t('请检查续费日期、金额、币种和便签正文'))
  return { assetId, requestId, expectedDue, newDue, amountMinor, currency, paidAt, noteContent }
}

export function checkReplay(saved: string, incoming: string) {
  if (saved !== incoming) throw new ConflictError(t('该请求编号已用于其他续费参数'))
}

export type Renewal = {
  id: number, assetId: number | null, assetName: string, oldDue: string, newDue: string,
  amountMinor: number | null, currency: string | null, paidAt: string, noteId: number | null,
  requestId: string, createdAt: string
}
export interface RenewalStore {
  transaction<T>(fn: () => Promise<T>): Promise<T>
  candidates(): Promise<Candidate[]>
  history(id: number): Promise<Renewal[]>
  lookup(key: string): Promise<(Renewal & { hash: string }) | undefined>
  advance(id: number, due: string, next: string): Promise<string | undefined>
  insert(cmd: ReturnType<typeof command>, name: string, today: string, hash: string): Promise<number>
  clear(id: number, due: string): Promise<void>
  link(id: number, note: number): Promise<void>
  current(id: number): Promise<string | undefined>
  mark(id: number, due: string, today: string): Promise<boolean>
  snooze(id: number, due: string, until: string | null): Promise<void>
}
