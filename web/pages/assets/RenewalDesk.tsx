import { useEffect, useRef, useState } from 'react'
import { CalendarClock, ChevronDown } from 'lucide-react'
import { Button, Field, Spinner } from '../../components/ui'
import { request } from '../../lib/api'
import { t } from '../../lib/i18n'
import { parseRenewalFilterParam, renewalFilterCount, type RenewalFilter } from '../../../shared/renewals'
import type { Renewal, workbench } from '../../../server/contexts/assets/domain/renewals'
import './renewals.css'

type Page = ReturnType<typeof workbench>
type Item = Page['items'][number]
export type RenewalTarget = { key: number; bucket: RenewalFilter }
type Props = { onSaved: () => void, onEdit: (id: number) => void, target?: RenewalTarget | null }
const size = 50
const path = (id: number) => '/assets/' + id + '/renewals'
const reminder = (item: Item, body: object) => request<{ shown?: boolean }>('/assets/' + item.id + '/reminder', {
  method: 'PUT', body: JSON.stringify({ expectedDue: item.due, ...body }),
})

function syncRenewalUrl(bucket: RenewalFilter | null) {
  const url = new URL(window.location.href)
  if (bucket) url.searchParams.set('renewals', bucket)
  else url.searchParams.delete('renewals')
  const next = url.pathname + url.search + url.hash
  if (next !== window.location.pathname + window.location.search + window.location.hash) {
    window.history.replaceState(null, '', next)
  }
}

function Badge({ item }: { item: Item }) {
  const ref = useRef<HTMLSpanElement>(null)
  const [shown, setShown] = useState(false)
  useEffect(() => {
    if (!item.remind) return
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return
      observer.disconnect()
      reminder(item, { shown: true }).then(r => setShown(!!r.shown)).catch(() => {})
    })
    observer.observe(ref.current!)
    return () => observer.disconnect()
  }, [item])
  return <span ref={ref}>{shown && <strong>{t('到期提醒')}</strong>}</span>
}

function digits(code: string) {
  return new Intl.NumberFormat('en', { style: 'currency', currency: code }).resolvedOptions().maximumFractionDigits ?? 2
}

// 按币种精度拆分十进制输入，避免浮点乘法丢分。
function minor(amount: string, code: string) {
  const [whole, fraction = ''] = amount.split('.')
  const precision = digits(code)
  const value = Number(whole + fraction.padEnd(precision, '0'))
  if (!/^\d+(\.\d+)?$/.test(amount) || fraction.length > precision || !Number.isSafeInteger(value))
    throw new Error(t('金额格式或币种精度不正确'))
  return value
}

export function RenewalHistory({ id }: { id: number }) {
  const [history, setHistory] = useState<Renewal[]>()
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    request<Renewal[]>(path(id)).then(rows => { if (active) setHistory(rows) })
      .catch(e => { if (active) setError(e.message) })
    return () => { active = false }
  }, [id])

  if (error) return <p role="alert">{error}</p>
  if (!history) return <Spinner />
  return <section>
    <h4>{t('续费记录')}</h4>
    {!history.length && <p>{t('暂无续费记录')}</p>}
    {history.map(r => <p key={r.id}>{r.paidAt} · {r.oldDue} → {r.newDue}
      {r.currency && r.amountMinor != null && <b> · {r.currency} {(r.amountMinor / 10 ** digits(r.currency)).toFixed(digits(r.currency))}</b>}
      {r.noteId && <span> · {t('便签')} #{r.noteId}</span>}</p>)}
  </section>
}

function Registration({ item, onSaved, onEdit }: Props & { item: Item }) {
  const [saved, setSaved] = useState<Renewal>()
  const [busy, setBusy] = useState(false)
  const submitting = useRef(false)
  const [note, setNote] = useState(false)
  const [error, setError] = useState('')
  const attempt = useRef({ body: '', id: '' })
  async function submit(data: FormData) {
    if (submitting.current) return
    submitting.current = true
    setBusy(true)
    setError('')
    try {
      const currency = String(data.get('currency')).toUpperCase()
      const amount = String(data.get('amount'))
      const payload = { expectedDue: item.due, newDue: data.get('due'),
        ...(amount && { amountMinor: minor(amount, currency), currency }),
        ...(note && { noteContent: data.get('content') }) }
      const body = JSON.stringify(payload)
      if (attempt.current.body !== body) attempt.current = { body, id: crypto.randomUUID() }
      const result = await request<Renewal>(path(item.id), {
        method: 'POST', body: JSON.stringify({ ...payload, requestId: attempt.current.id }),
      })
      setSaved(result)
      onSaved()
    } catch (e) { setError((e as Error).message) }
    finally { submitting.current = false; setBusy(false) }
  }

  return <section className="renew-detail">
    <h3>{item.name}</h3>
    <p>{t('原到期日')} · {item.due}</p>
    {saved ? <strong role="status">{t('已登记续费')} · {saved.newDue}</strong>
      : item.bucket === 'invalid' ? <Button onClick={() => onEdit(item.id)}>{t('修正资产日期')}</Button>
      : <form onSubmit={e => { e.preventDefault(); void submit(new FormData(e.currentTarget)) }}>
        <Field label={t('新到期日')}><input name="due" type="date" required min={item.due} /></Field>
        <div className="renew-money">
          <Field label={t('实付金额（可选）')}><input name="amount" inputMode="decimal" placeholder="0" /></Field>
          <Field label={t('实付币种')}><input name="currency" maxLength={3} pattern="[A-Za-z]{3}"
            defaultValue={/^[a-z]{3}$/i.test(item.currency) ? item.currency : 'CNY'} required /></Field>
        </div>
        <label><input type="checkbox" checked={note} onChange={e => setNote(e.target.checked)} /> {t('生成关联便签')}</label>
        {note && <textarea aria-label={t('关联便签正文')} name="content" rows={3} defaultValue={item.name + ' · ' + t('续费记录')} required />}
        <Button variant="primary" type="submit" disabled={busy}>{t('确认续费')}</Button>
      </form>}
    {error && <p role="alert">{error}</p>}
    <RenewalHistory key={saved?.id} id={item.id} />
  </section>
}

export function RenewalDesk({ onSaved, onEdit, target }: Props) {
  const sectionRef = useRef<HTMLElement>(null)
  const initialBucket = target?.bucket ?? parseRenewalFilterParam(window.location.search)
  const [open, setOpen] = useState(initialBucket !== null)
  const [bucket, setBucket] = useState<RenewalFilter>(initialBucket ?? 'all')
  const [offset, setOffset] = useState(0)
  const [page, setPage] = useState<Page>()
  const [item, select] = useState<Item>()
  const [revision, refresh] = useState(0)
  const [error, setError] = useState('')
  const labels: Record<RenewalFilter, string> = {
    all: t('全部到期项'),
    next30: t('未来 30 天'),
    overdue: t('已逾期'),
    week: t('本周 0–7 天'),
    month: t('8–30 天'),
    invalid: t('待修日期'),
  }
  useEffect(() => {
    if (!target) return
    setOpen(true)
    select(undefined)
    setPage(undefined)
    setBucket(target.bucket)
    setOffset(0)
    refresh(n => n + 1)
    syncRenewalUrl(target.bucket)
    requestAnimationFrame(() => sectionRef.current?.scrollIntoView({ block: 'nearest' }))
  }, [target?.key])
  useEffect(() => {
    if (!open) return
    let active = true
    setError('')
    request<Page>(`/renewals?bucket=${bucket}&limit=${size}&offset=${offset}`).then(data => {
      if (!active) return
      if (!data.items.length && offset) setOffset(Math.max(0, offset - size))
      else setPage(data)
    }).catch(e => { if (active) setError(e.message) })
    return () => { active = false }
  }, [open, bucket, offset, revision])

  function navigate(next: RenewalFilter, start = 0) {
    select(undefined)
    setPage(undefined)
    setBucket(next)
    setOffset(start)
    refresh(n => n + 1)
    syncRenewalUrl(next)
  }
  function toggle() {
    if (open) {
      setOpen(false)
      syncRenewalUrl(null)
    } else {
      setOpen(true)
      navigate('all')
    }
  }
  return <section ref={sectionRef} className="renew">
    <button className="renew-toggle" aria-expanded={open} onClick={toggle}>
      <CalendarClock size={18} /> {t('续费工作台')}
      <ChevronDown size={16} />
    </button>
    {open && <div className="renew-body">
      <div className="renew-tabs">
        {(Object.keys(labels) as RenewalFilter[]).map(k =>
          <Button key={k} size="sm" variant={bucket === k ? 'primary' : 'ghost'} aria-pressed={bucket === k} onClick={() => navigate(k)}>
            {labels[k]} {page && renewalFilterCount(page.counts, k)}
          </Button>)}
      </div>
      {error && <p role="alert">{error}</p>}
      {page ? <>
        <p>{t('原价参考（不换汇）')} · {Object.entries(page.subtotals).map(([c,v]) => c + ' ' + v.toLocaleString()).join(' / ') || '—'}
          {' · '}{t('缺价 {n} 笔', { n: page.missingPrice })}</p>
        <div className="renew-grid">
          <div>
            <div className="renew-list">
              {!page.total && <p>{t('本组暂无资产')}</p>}
              {page.items.map(row => {
                const later = row.snoozeUntil && row.snoozeUntil > page.today
                return <div className="renew-row" key={row.id} data-active={item?.id === row.id}>
                  <button className="renew-pick" onClick={() => select(row)}>
                    <b>{row.name}</b> <Badge key={row.due + row.snoozeUntil} item={row} />
                    <small>{row.due} · {labels[row.bucket]} {later && ' · ' + row.snoozeUntil}</small>
                  </button>
                  {row.bucket !== 'invalid' && <Button size="sm" onClick={async () => {
                    const tomorrow = new Date(Date.parse(page.today) + 86400000).toISOString().slice(0, 10)
                    try { await reminder(row, { snoozeUntil: later ? null : tomorrow }); refresh(n => n + 1) }
                    catch (e) { setError((e as Error).message) }
                  }}>{later ? t('取消稍后提醒') : t('稍后提醒')}</Button>}
                </div>
              })}
            </div>
            {page.total > size && <div className="renew-tabs">
              <Button size="sm" disabled={!offset} onClick={() => navigate(bucket, offset - size)}>{t('上一页')}</Button>
              {offset + 1}–{offset + page.items.length} / {page.total}
              <Button size="sm" disabled={offset + size >= page.total} onClick={() => navigate(bucket, offset + size)}>{t('下一页')}</Button>
            </div>}
          </div>
          {!item && <p>{t('选择资产，核对到期日与续费记录')}</p>}
          {item && <Registration key={item.id + item.due} item={item}
            onEdit={id => { setOpen(false); onEdit(id) }}
            onSaved={() => { onSaved(); refresh(n => n + 1) }} />}
        </div>
      </> : !error && <Spinner />}
    </div>}
  </section>
}
