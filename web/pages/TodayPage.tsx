import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, ArrowUpRight, BellRing, CalendarClock, CalendarDays, CircleCheck, Clock, ListChecks, RefreshCw } from 'lucide-react'
import { request } from '../lib/api'
import { t } from '../lib/i18n'
import { HOME_KEY, readHome, type Page } from '../lib/paths'
import { eventSummary, taskPriorities, taskQuery, taskState } from '../lib/workflow'
import { combineUpcomingRenewals, type RenewalCounts, type RenewalFilter } from '../../shared/renewals'
import { QuickCapture, type Attempt } from './InboxPage'
import type { InboxUploadStore } from './inbox/useInboxUpload'
import { MyViewsSection } from '../components/MyViewsSection'
import type { SavedViewDto } from '../../shared/views'
import '../styles/today.css'

type Props = {
  attempts: Map<string, Attempt>
  uploads: InboxUploadStore
  refreshMeta: () => void
  navigate: (page: Page) => void
  openTask: (id?: number, view?: string) => void
  openEvent: (id?: number) => void
  openAsset: (id: number) => void
  openRenewals: (bucket?: RenewalFilter) => void
  openNote: (id: number) => void
  openView: (view: SavedViewDto) => void
  openViewItem: (view: SavedViewDto, item: Record<string, unknown>) => void
}
type Task = { id: number; title: string; status: string; priority: string; dueAt?: string; dueDate?: string }
type Incident = { id: number; type: string; summary: string }
type Renewal = { id: number; name: string; due: string }
type RenewalPage = { items: Renewal[]; total: number; counts: RenewalCounts; next30: number }
type RenewalSummary = ReturnType<typeof combineUpcomingRenewals<Renewal>>
type Row = { id: number; label: string; meta?: string; priority?: string; open: () => void }
type Preview<T> = { items: T[]; total?: number }
type Feed<T> = {
  title: string; icon: typeof Clock; load: () => Promise<Preview<T>>; row: (item: T) => Row
  more: () => void; revision: number; onCount?: (count: number) => void
}
type UrgentCounts = { rev: number; today: number; overdueTasks: number; incidents: number; overdueAssets: number }

// 分栏独立加载，接口失败时不把错误显示成空队列。
function Queue<T>({ title, icon: Icon, load, row, more, revision, onCount }: Feed<T>) {
  const [page, setPage] = useState<Preview<T>>()
  const [failed, setFailed] = useState(false)
  const [retry, refresh] = useState(0)
  useEffect(() => {
    let active = true
    setFailed(false)
    setPage(undefined)
    load().then(result => {
      if (!active) return
      setPage(result)
      if (result.total != null) onCount?.(result.total)
    }).catch(() => { if (active) setFailed(true) })
    return () => { active = false }
  }, [revision, retry])
  const items = page?.items.slice(0, 5)
  const remaining = (page?.total ?? 0) - (items?.length ?? 0)
  return <section className="card today-queue">
    <h3><button onClick={more}><Icon size={17} />{title}<ArrowUpRight size={15} /></button>
      {page?.total != null && <span className="today-count">{page.total}</span>}</h3>
    {failed ? <button className="btn btn-sm" onClick={() => refresh(n => n+1)}>{t('加载失败，重试')}</button>
      : !items ? <span role="status">{t('加载中…')}</span>
      : !items.length ? <span className="muted">{t('暂无事项')}</span>
      : items.map(row).map(item => <button key={item.id} className="today-entry" onClick={item.open}>
        <span>{item.label}</span><small>
          {item.priority && <span className="today-priority" data-priority={item.priority}>{taskPriorities()[item.priority]}</span>}
          #{item.id} {item.meta}</small>
      </button>)}
    {remaining > 0 && <button className="btn btn-ghost today-more" onClick={more}>{t('还有 {n} 条 · 查看更多', { n: remaining })}</button>}
  </section>
}

// 续费栏：未来 30 天（week + month）独立统计与预览，逾期资产单独提示并直达对应筛选，不混入未来 30 天总数。
function RenewalsQueue({ revision, openAsset, openRenewals, onOverdueCount }: {
  revision: number
  openAsset: (id: number) => void
  openRenewals: (bucket?: RenewalFilter) => void
  onOverdueCount?: (count: number) => void
}) {
  const [summary, setSummary] = useState<RenewalSummary>()
  const [failed, setFailed] = useState(false)
  const [retry, refresh] = useState(0)
  useEffect(() => {
    let active = true
    setFailed(false)
    setSummary(undefined)
    Promise.all([
      request<RenewalPage>('/renewals?bucket=week&limit=5'),
      request<RenewalPage>('/renewals?bucket=month&limit=5'),
    ]).then(([week, month]) => {
      if (!active) return
      const next = combineUpcomingRenewals(week, month, 5)
      setSummary(next)
      onOverdueCount?.(next.counts.overdue)
    }).catch(() => { if (active) setFailed(true) })
    return () => { active = false }
  }, [revision, retry])

  return <section className="card today-queue today-renewals">
    <h3>
      <button type="button" onClick={() => openRenewals('next30')}>
        <CalendarClock size={17} />{t('近期续费（30 天内）')}<ArrowUpRight size={15} />
      </button>
      {summary && <span className="today-count">{summary.total}</span>}
    </h3>
    {failed ? <button className="btn btn-sm" onClick={() => refresh(n => n+1)}>{t('加载失败，重试')}</button>
      : !summary ? <span role="status">{t('加载中…')}</span>
      : <>
        {summary.total > 0 && <div className="today-renewal-scopes">
          <button type="button" className="today-scope-chip" onClick={() => openRenewals('week')}>
            {t('本周 0–7 天')} <strong>{summary.counts.week}</strong>
          </button>
          <button type="button" className="today-scope-chip" onClick={() => openRenewals('month')}>
            {t('8–30 天')} <strong>{summary.counts.month}</strong>
          </button>
        </div>}
        {!summary.items.length
          ? <span className="muted">{t('暂无事项')}</span>
          : summary.items.map(r => <button key={r.id} className="today-entry" onClick={() => openAsset(r.id)}>
            <span>{r.name}</span><small>#{r.id} {r.due}</small>
          </button>)}
        {summary.remaining > 0 && (
          <button type="button" className="btn btn-ghost today-more" onClick={() => openRenewals('next30')}>
            {t('还有 {n} 条 · 查看更多', { n: summary.remaining })}
          </button>
        )}
        {summary.counts.overdue > 0 && (
          <button type="button" className="today-overdue-link" onClick={() => openRenewals('overdue')}>
            <AlertTriangle size={14} />
            <span>{t('已逾期资产 {n} 项', { n: summary.counts.overdue })}</span>
            <ArrowUpRight size={14} />
          </button>
        )}
        {summary.counts.invalid > 0 && (
          <button type="button" className="today-invalid-link" onClick={() => openRenewals('invalid')}>
            <span>{t('待修日期 {n} 项', { n: summary.counts.invalid })}</span>
            <ArrowUpRight size={14} />
          </button>
        )}
      </>}
  </section>
}

const list = <T,>(path: string) => request<Preview<T>>(path + '&limit=5')
const guideKey = 'pinboard-workflow-guide'
function guideVisible() {
  try { return localStorage.getItem(guideKey) !== 'skip' } catch { return true }
}

const emptyUrgent = (rev: number): UrgentCounts => ({ rev, today: 0, overdueTasks: 0, incidents: 0, overdueAssets: 0 })

export default function TodayPage(props: Props) {
  const { navigate, openTask, openEvent, openAsset, openRenewals } = props
  const [revision, refresh] = useState(0)
  const [guide, showGuide] = useState(guideVisible)
  const [home, setHome] = useState(readHome)
  const [urgent, setUrgent] = useState<UrgentCounts>(() => emptyUrgent(0))
  const reportUrgent = useCallback((field: Exclude<keyof UrgentCounts, 'rev'>, rev: number, count: number) => {
    setUrgent(prev => prev.rev === rev
      ? (prev[field] === count ? prev : { ...prev, [field]: count })
      : { ...emptyUrgent(rev), [field]: count })
  }, [])
  const currentUrgent = urgent.rev === revision ? urgent : emptyUrgent(revision)
  const hasUrgent = currentUrgent.today > 0 || currentUrgent.overdueTasks > 0 || currentUrgent.incidents > 0 || currentUrgent.overdueAssets > 0

  const taskRow = (task: Task) => ({
    id: task.id, label: task.title, priority: task.priority, open: () => openTask(task.id),
    meta: taskState(task.status) + ' · ' + (task.dueAt ? new Date(task.dueAt).toLocaleString() : task.dueDate || t('无截止时间')),
  })
  const queue = (view: 'today' | 'overdue' | 'todo') => ({
    load: () => list<Task>('/tasks?' + taskQuery(view)), more: () => openTask(undefined, view), row: taskRow, revision,
  })
  return <div className="page page-wide ib-page today-page">
    <div className="ib-actions">
      <label>{t('默认首页')} <select className="input" value={home} onChange={e => {
        const next = e.target.value === 'notes' ? 'notes' : 'today'
        setHome(next)
        try { localStorage.setItem(HOME_KEY, next) } catch { /* 隐私模式 */ }
      }}>
        <option value="today">{t('今天')}</option><option value="notes">{t('便签')}</option>
      </select></label>
      <button className="btn btn-sm" onClick={() => refresh(n => n+1)}><RefreshCw size={14} />{t('刷新')}</button>
      <button className="btn btn-ghost btn-sm" aria-expanded={guide} onClick={() => {
        showGuide(!guide)
        try { localStorage.setItem(guideKey, guide ? 'skip' : 'show') } catch { /* 隐私模式 */ }
      }}>{guide ? t('跳过示例') : t('查看示例')}</button>
    </div>
    {hasUrgent && <nav className="today-urgent" aria-label={t('紧急概览')}>
      {currentUrgent.today > 0 && <button type="button" className="today-urgent-pill" onClick={() => openTask(undefined, 'today')}>
        <CalendarDays size={14} /><span>{t('今日截止 {n}', { n: currentUrgent.today })}</span>
      </button>}
      {currentUrgent.overdueTasks > 0 && <button type="button" className="today-urgent-pill is-danger" onClick={() => openTask(undefined, 'overdue')}>
        <Clock size={14} /><span>{t('逾期任务 {n}', { n: currentUrgent.overdueTasks })}</span>
      </button>}
      {currentUrgent.incidents > 0 && <button type="button" className="today-urgent-pill is-danger" onClick={() => openEvent()}>
        <BellRing size={14} /><span>{t('严重事件 {n}', { n: currentUrgent.incidents })}</span>
      </button>}
      {currentUrgent.overdueAssets > 0 && <button type="button" className="today-urgent-pill is-danger" onClick={() => openRenewals('overdue')}>
        <AlertTriangle size={14} /><span>{t('已逾期资产 {n} 项', { n: currentUrgent.overdueAssets })}</span>
      </button>}
    </nav>}
    {guide && <section className="card today-guide">
      <strong>{t('试一试：收录 → 任务 → 交付 → 验收')}</strong>
      <p>{t('在下方收录“整理本周周报”，查看记录并转为待办。打开任务，自己完成或指派给 Agent。填好交付说明并提交验收，再到协作面板通过或退回。')}</p>
    </section>}
    <QuickCapture {...props} refreshMeta={() => { props.refreshMeta(); refresh(n => n+1) }} />
    <div className="today-grid">
      <Queue title={t('今日截止')} icon={CalendarDays} {...queue('today')} onCount={n => reportUrgent('today', revision, n)} />
      <Queue title={t('待我验收')} icon={CircleCheck} revision={revision} row={taskRow}
        load={() => list<Task>('/tasks?view=in_review')} more={() => navigate('collab')} />
      <Queue title={t('未处理的严重事件')} icon={BellRing} revision={revision}
        load={() => list<Incident>('/events?severity=critical&handlingStatus=new')} more={() => openEvent()}
        onCount={n => reportUrgent('incidents', revision, n)}
        row={ev => ({ id: ev.id, label: eventSummary(ev), open: () => openEvent(ev.id) })} />
      <Queue title={t('逾期')} icon={Clock} {...queue('overdue')} onCount={n => reportUrgent('overdueTasks', revision, n)} />
      <Queue title={t('待办')} icon={ListChecks} {...queue('todo')} />
      <RenewalsQueue revision={revision} openAsset={openAsset} openRenewals={openRenewals}
        onOverdueCount={n => reportUrgent('overdueAssets', revision, n)} />
    </div>
    <MyViewsSection revision={revision} onOpenView={props.openView} onOpenItem={props.openViewItem} />
  </div>
}
