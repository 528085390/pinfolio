import { taskState, taskQuery, taskPriorities, taskExecutionBadge, eventSummary } from '../lib/workflow'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Activity, AlertTriangle, ArrowUpRight, BellRing, CalendarClock, CalendarDays, CircleCheck, Clock, ListChecks, RefreshCw, User } from 'lucide-react'
import { request } from '../lib/api'
import { t } from '../lib/i18n'
import { useVisibilityPoll } from '../lib/visibility-poll'
import { stamp } from '../lib/format'
import { HOME_KEY, readHome, type Page } from '../lib/paths'
import { combineUpcomingRenewals, type RenewalCounts, type RenewalFilter } from '../../shared/renewals'
import type { TaskExecutionHint } from '../../shared/kettu'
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
  openTask: (id?: number, view?: string, execution?: string) => void
  openEvent: (id?: number) => void
  openAsset: (id: number) => void
  openRenewals: (bucket?: RenewalFilter) => void
  openNote: (id: number) => void
  openView: (view: SavedViewDto) => void
  openViewItem: (view: SavedViewDto, item: Record<string, unknown>) => void
}
type Task = {
  id: number
  title: string
  status: string
  priority: string
  blocked?: boolean
  queueEnabled?: boolean
  queueState?: string
  executionState?: string
  executionStage?: string | null
  executionHint?: TaskExecutionHint
  assigneeKind?: string
  assigneeName?: string
  dueAt?: string
  dueDate?: string
}
type Incident = { id: number; type: string; summary: string }
type Renewal = { id: number; name: string; due: string }
type RenewalPage = { items: Renewal[]; total: number; counts: RenewalCounts; next30: number }
type RenewalSummary = ReturnType<typeof combineUpcomingRenewals<Renewal>>
type Row = {
  id: number
  label: string
  meta?: string
  priority?: string
  blocked?: boolean
  queueBadge?: string
  queueTone?: 'accent' | 'danger' | 'neutral'
  queueDetails?: string[]
  open: () => void
}
type Preview<T> = { items: T[]; total?: number }
type CountState = number | 'loading' | 'error'
type Feed<T> = {
  title: string; icon: typeof Clock; load: () => Promise<Preview<T>>; row: (item: T) => Row
  more: () => void; revision: number; onCount?: (state: CountState) => void; onLoaded?: () => void
}
type StatusCounts = {
  rev: number
  today: CountState
  overdueTasks: CountState
  incidents: CountState
  overdueAssets: CountState
  renewals: CountState
  todo: CountState
  queued: CountState
  running: CountState
  recovery: CountState
  manual: CountState
  inReview: CountState
}

// 分栏独立加载，接口失败时不把错误显示成空队列。
function Queue<T>({ title, icon: Icon, load, row, more, revision, onCount, onLoaded }: Feed<T>) {
  const [page, setPage] = useState<Preview<T>>()
  const [failed, setFailed] = useState(false)
  const [retry, refresh] = useState(0)
  useEffect(() => {
    let active = true
    setFailed(false)
    load().then(result => {
      if (!active) return
      setPage(result)
      onLoaded?.()
      onCount?.(result.total ?? result.items.length)
    }).catch(() => {
      if (!active) return
      setFailed(true)
      setPage(undefined)
      onCount?.('error')
    })
    return () => { active = false }
  }, [revision, retry])
  const items = page?.items.slice(0, 5)
  if (items?.length === 0 && !page?.total) return null
  const remaining = (page?.total ?? 0) - (items?.length ?? 0)
  return <section className="card today-queue">
    <h3><button onClick={more}><Icon size={17} />{title}<ArrowUpRight size={15} /></button>
      {page?.total != null && <span className="today-count">{page.total}</span>}</h3>
    {failed ? <button className="btn btn-sm" onClick={() => refresh(n => n+1)}>{t('加载失败，重试')}</button>
      : !items ? <span role="status" className="muted">{t('加载中…')}</span>
      : items.map(row).map(item => <button key={item.id} className="today-entry" onClick={item.open}>
        <span className="today-entry-title" title={item.label}>{item.label}</span><small>
          {item.priority && <span className="today-priority" data-priority={item.priority}>{taskPriorities()[item.priority]}</span>}
          {item.blocked && <span className="today-state-pill is-danger">{t('受阻')}</span>}
          {item.queueBadge && <span className={'today-state-pill ' + (item.queueTone === 'danger' ? 'is-danger' : item.queueTone === 'neutral' ? 'is-neutral' : 'is-accent')}>{item.queueBadge}</span>}
          {item.queueDetails?.map(d => <span key={d} className="today-state-pill is-danger">{d}</span>)}
          <span className="today-entry-meta">#{item.id}{item.meta ? ' ' + item.meta : ''}</span></small>
      </button>)}
    {remaining > 0 && <button className="btn btn-ghost today-more" onClick={more}>{t('还有 {n} 条 · 查看更多', { n: remaining })}</button>}
  </section>
}

// 待恢复 / 异常任务首屏警示卡：与顶部计数共用同一请求，仅在存在待恢复项时占首屏位置。
function RecoveryAlert({ revision, openTask, onCount, onLoaded }: {
  revision: number
  openTask: Props['openTask']
  onCount: (state: CountState) => void
  onLoaded: () => void
}) {
  const [page, setPage] = useState<Preview<Task>>()
  const [failed, setFailed] = useState(false)
  const [retry, refresh] = useState(0)
  useEffect(() => {
    let active = true
    setFailed(false)
    list<Task>('/tasks?execution=recovery').then(result => {
      if (!active) return
      setPage(result)
      onLoaded()
      onCount(result.total ?? result.items.length)
    }).catch(() => {
      if (!active) return
      setFailed(true)
      setPage(undefined)
      onCount('error')
    })
    return () => { active = false }
  }, [revision, retry])

  if (failed) {
    return <section className="card today-queue today-recovery" role="alert">
      <button className="btn btn-sm" onClick={() => refresh(n => n + 1)}>{t('加载失败，重试')}</button>
    </section>
  }
  if (!page?.items.length) return null
  const items = page.items.slice(0, 5)
  const total = page.total ?? items.length
  const remaining = total - items.length
  return <section className="card today-queue today-recovery" role="region" aria-label={t('待恢复 / 需确认')}>
    <h3>
      <button type="button" onClick={() => openTask(undefined, undefined, 'recovery')}>
        <AlertTriangle size={17} />{t('待恢复 / 需确认')}<ArrowUpRight size={15} />
      </button>
      <span className="today-count">{total}</span>
    </h3>
    <p className="today-recovery-note">{t('以下任务没有有效执行租约或结果未确认，未计入「执行中」。请核对后人工恢复，勿盲目重派。')}</p>
    {items.map(task => {
      const badge = taskExecutionBadge(task)
      return <button key={task.id} type="button" className="today-entry today-recovery-entry" onClick={() => openTask(task.id)}>
        <span className="today-entry-title" title={task.title}>{task.title}</span>
        <small>
          {badge && <span className="today-state-pill is-danger">{badge.label}</span>}
          {badge?.details.map(d => <span key={d} className="today-state-pill is-danger">{d}</span>)}
          <span className="today-entry-meta">#{task.id} {taskState(task.status)}</span>
          <span className="today-recovery-action">{t('查看异常详情')}</span>
        </small>
      </button>
    })}
    {remaining > 0 && <button type="button" className="btn btn-ghost today-more" onClick={() => openTask(undefined, undefined, 'recovery')}>
      {t('还有 {n} 条 · 查看更多', { n: remaining })}
    </button>}
  </section>
}

const renewalCount = (s: RenewalSummary) => s.total + s.counts.overdue + s.counts.invalid

// 续费栏：未来 30 天（week + month）独立统计与预览，逾期资产单独提示并直达对应筛选，不混入未来 30 天总数。
function RenewalsQueue({ revision, openAsset, openRenewals, onOverdueCount, onCount, onLoaded }: {
  revision: number
  openAsset: (id: number) => void
  openRenewals: (bucket?: RenewalFilter) => void
  onCount: (state: CountState) => void
  onOverdueCount?: (state: CountState) => void
  onLoaded?: () => void
}) {
  const [summary, setSummary] = useState<RenewalSummary>()
  const [failed, setFailed] = useState(false)
  const [retry, refresh] = useState(0)
  useEffect(() => {
    let active = true
    setFailed(false)
    setSummary(undefined)
    onOverdueCount?.('loading')
    onCount('loading')
    Promise.all([
      request<RenewalPage>('/renewals?bucket=week&limit=5'),
      request<RenewalPage>('/renewals?bucket=month&limit=5'),
    ]).then(([week, month]) => {
      if (!active) return
      const next = combineUpcomingRenewals(week, month, 5)
      setSummary(next)
      onLoaded?.()
      onOverdueCount?.(next.counts.overdue)
      onCount(renewalCount(next))
    }).catch(() => {
      if (!active) return
      setFailed(true)
      onOverdueCount?.('error')
      onCount('error')
    })
    return () => { active = false }
  }, [revision, retry])

  if (summary && renewalCount(summary) === 0) return null
  return <section className="card today-queue today-renewals">
    <h3>
      <button type="button" onClick={() => openRenewals('next30')}>
        <CalendarClock size={17} />{t('近期续费（30 天内）')}<ArrowUpRight size={15} />
      </button>
      {summary && <span className="today-count">{summary.total}</span>}
    </h3>
    {failed ? <button className="btn btn-sm" onClick={() => refresh(n => n+1)}>{t('加载失败，重试')}</button>
      : !summary ? <span role="status" className="muted">{t('加载中…')}</span>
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
            <span className="today-entry-title" title={r.name}>{r.name}</span><small><span className="today-entry-meta">#{r.id} {r.due}</span></small>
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
const workflowDoneKey = 'pinboard-workflow-done'
function guideVisible() {
  try {
    const pref = localStorage.getItem(guideKey)
    if (pref === 'show') return true
    if (pref === 'skip') return false
    // 已完成「捕获 → 任务 → 交付」流程后默认收起，仍可通过「查看示例」手动展开。
    return localStorage.getItem(workflowDoneKey) !== '1'
  } catch { return true }
}

const emptyCounts = (rev: number): StatusCounts => ({
  rev,
  today: 'loading',
  overdueTasks: 'loading',
  incidents: 'loading',
  overdueAssets: 'loading',
  renewals: 'loading',
  todo: 'loading',
  queued: 'loading',
  running: 'loading',
  recovery: 'loading',
  manual: 'loading',
  inReview: 'loading',
})

const countNum = (v: CountState) => typeof v === 'number' ? v : 0
const countText = (v: CountState) => v === 'loading' ? '…' : v === 'error' ? '!' : String(v)

export default function TodayPage(props: Props) {
  const { openTask, openEvent, openAsset, openRenewals } = props
  const [revision, refresh] = useState(0)
  // 只在前台同步任务，保留上次结果直到新请求返回，避免轮询时空卡反复挤动列表。
  const [tick, syncTasks] = useState(0)
  useVisibilityPoll(() => syncTasks(n => n + 1), 30_000)
  const taskRevision = revision + tick
  const [guide, showGuide] = useState(guideVisible)
  const guideTouchedRef = useRef(false)
  const workflowDoneRef = useRef(false)
  function toggleGuide(visible: boolean) {
    guideTouchedRef.current = true
    if (visible) requestAnimationFrame(() => document.querySelector<HTMLElement>('.today-guide')?.focus())
    showGuide(visible)
    try { localStorage.setItem(guideKey, visible ? 'show' : 'skip') } catch { /* 隐私模式 */ }
  }
  // 捕获→任务→交付完成后自动收起教程（服务端只读判定是否存在收录来源的已交付任务）。
  useEffect(() => {
    if (guideTouchedRef.current || workflowDoneRef.current) return
    try {
      if (localStorage.getItem(workflowDoneKey) === '1') {
        workflowDoneRef.current = true
        return
      }
    } catch { /* 隐私模式 */ }
    let alive = true
    request<{ completed: boolean }>('/tasks/workflow-complete').then((res) => {
      if (!alive || !res.completed) return
      workflowDoneRef.current = true
      if (guideTouchedRef.current) return
      let userShow = false
      try {
        userShow = localStorage.getItem(guideKey) === 'show'
        localStorage.setItem(workflowDoneKey, '1')
      } catch { /* 隐私模式 */ }
      if (!userShow) {
        showGuide(false)
        try { localStorage.setItem(guideKey, 'skip') } catch { /* 隐私模式 */ }
      }
    }).catch(() => { /* 离线时保持现状 */ })
    return () => { alive = false }
  }, [revision, tick])
  const [home, setHome] = useState(readHome)
  const [syncedAt, setSyncedAt] = useState<string>()
  const [counts, setCounts] = useState<StatusCounts>(() => emptyCounts(0))
  const reportCount = useCallback((field: Exclude<keyof StatusCounts, 'rev'>, rev: number, state: CountState) => {
    setCounts(prev => prev.rev === rev
      ? (prev[field] === state ? prev : { ...prev, [field]: state })
      : { ...emptyCounts(rev), [field]: state })
  }, [])
  const markLoaded = useCallback(() => {
    setSyncedAt(new Date().toISOString())
  }, [])
  useEffect(() => {
    let active = true
    request<Preview<Task>>('/tasks?execution=queued&limit=1').then(result => {
      if (!active) return
      reportCount('queued', revision, result.total ?? result.items.length)
    }).catch(() => {
      if (!active) return
      reportCount('queued', revision, 'error')
    })
    return () => { active = false }
  }, [revision, tick, reportCount])
  const current = counts.rev === revision ? counts : emptyCounts(revision)
  const hasUrgent = countNum(current.today) > 0 || countNum(current.overdueTasks) > 0 ||
    countNum(current.incidents) > 0 || countNum(current.overdueAssets) > 0
  const hasStatusError = current.todo === 'error' || current.queued === 'error' ||
    current.running === 'error' || current.recovery === 'error' ||
    current.manual === 'error' || current.inReview === 'error'

  const taskRow = (task: Task): Row => {
    const badge = taskExecutionBadge(task)
    return {
      id: task.id,
      label: task.title,
      priority: task.priority,
      blocked: Boolean(task.blocked),
      queueBadge: badge?.label,
      queueTone: badge?.tone,
      queueDetails: badge?.details,
      open: () => openTask(task.id),
      meta: taskState(task.status) + ' · ' + (task.dueAt ? new Date(task.dueAt).toLocaleString() : task.dueDate || t('无截止时间')),
    }
  }
  const queue = (view: 'today' | 'overdue' | 'todo') => ({
    load: () => list<Task>('/tasks?' + taskQuery(view)), more: () => openTask(undefined, view), row: taskRow, revision: taskRevision,
    onLoaded: markLoaded,
  })
  const execQueue = (execution: 'running' | 'manual') => ({
    load: () => list<Task>('/tasks?execution=' + execution),
    more: () => openTask(undefined, undefined, execution),
    row: taskRow,
    revision: taskRevision,
    onLoaded: markLoaded,
  })
  return <div className="page page-wide ib-page today-page">
    <div className="ib-actions today-topbar">
      {syncedAt && <span className="today-synced muted" role="status">{t('更新于 {time}', { time: stamp(syncedAt) })}</span>}
      <label>{t('默认首页')} <select className="input" value={home} onChange={e => {
        const next = e.target.value === 'notes' ? 'notes' : 'today'
        setHome(next)
        try { localStorage.setItem(HOME_KEY, next) } catch { /* 隐私模式 */ }
      }}>
        <option value="today">{t('今天')}</option><option value="notes">{t('便签')}</option>
      </select></label>
      <button className="btn btn-sm" onClick={() => document.querySelector<HTMLTextAreaElement>('.today-page .ib-capture textarea')?.focus()}>
        {t('快速收录')}
      </button>
      <button className="btn btn-sm" onClick={() => refresh(n => n+1)}><RefreshCw size={14} />{t('刷新')}</button>
      <button className="btn btn-ghost btn-sm" aria-expanded={guide} onClick={() => toggleGuide(!guide)}>
        {guide ? t('跳过示例') : t('查看示例')}
      </button>
    </div>
    {hasUrgent && <nav className="today-urgent" aria-label={t('紧急概览')}>
      {countNum(current.today) > 0 && <button type="button" className="today-urgent-pill" onClick={() => openTask(undefined, 'today')}>
        <CalendarDays size={14} /><span>{t('今日截止 {n}', { n: countNum(current.today) })}</span>
      </button>}
      {countNum(current.overdueTasks) > 0 && <button type="button" className="today-urgent-pill is-danger" onClick={() => openTask(undefined, 'overdue')}>
        <Clock size={14} /><span>{t('逾期任务 {n}', { n: countNum(current.overdueTasks) })}</span>
      </button>}
      {countNum(current.incidents) > 0 && <button type="button" className="today-urgent-pill is-danger" onClick={() => openEvent()}>
        <BellRing size={14} /><span>{t('严重事件 {n}', { n: countNum(current.incidents) })}</span>
      </button>}
      {countNum(current.overdueAssets) > 0 && <button type="button" className="today-urgent-pill is-danger" onClick={() => openRenewals('overdue')}>
        <AlertTriangle size={14} /><span>{t('已逾期资产 {n} 项', { n: countNum(current.overdueAssets) })}</span>
      </button>}
    </nav>}
    <nav className="today-status-strip" aria-label={t('任务状态概览')}>
      <button type="button" className={'today-status-pill' + (current.todo === 'error' ? ' is-error' : '')}
        onClick={() => openTask(undefined, 'todo')}>
        <ListChecks size={14} />
        <span>{t('待执行')}</span>
        <strong>{countText(current.todo)}</strong>
      </button>
      <button type="button" className={'today-status-pill' + (current.queued === 'error' ? ' is-error' : '')}
        title={t('等待 Agent 领取的队列任务')}
        onClick={() => openTask(undefined, undefined, 'queued')}>
        <Clock size={14} />
        <span>{t('待领取')}</span>
        <strong>{countText(current.queued)}</strong>
      </button>
      <button type="button" className={'today-status-pill is-active' + (current.running === 'error' ? ' is-error' : '')}
        title={t('仅统计持有有效执行租约的任务')}
        onClick={() => openTask(undefined, undefined, 'running')}>
        <Activity size={14} />
        <span>{t('执行中')}</span>
        <strong>{countText(current.running)}</strong>
      </button>
      <button type="button" className={'today-status-pill' + (countNum(current.recovery) > 0 ? ' is-danger' : '') + (current.recovery === 'error' ? ' is-error' : '')}
        title={t('租约已过期、状态未知或交付受阻，需人工核对恢复')}
        onClick={() => openTask(undefined, undefined, 'recovery')}>
        <AlertTriangle size={14} />
        <span>{t('待恢复')}</span>
        <strong>{countText(current.recovery)}</strong>
      </button>
      <button type="button" className={'today-status-pill is-neutral' + (current.manual === 'error' ? ' is-error' : '')}
        title={t('无有效队列租约的进行中任务')}
        onClick={() => openTask(undefined, undefined, 'manual')}>
        <User size={14} />
        <span>{t('人工处理中')}</span>
        <strong>{countText(current.manual)}</strong>
      </button>
      <button type="button" className={'today-status-pill' + (countNum(current.inReview) > 0 ? ' is-review' : '') + (current.inReview === 'error' ? ' is-error' : '')}
        onClick={() => openTask(undefined, 'in_review')}>
        <CircleCheck size={14} />
        <span>{t('待我验收')}</span>
        <strong>{countText(current.inReview)}</strong>
      </button>
      {hasStatusError && <button type="button" className="btn btn-sm" onClick={() => refresh(n => n + 1)}>
        {t('部分状态加载失败，重试')}
      </button>}
    </nav>
    <RecoveryAlert revision={taskRevision} openTask={openTask}
      onLoaded={markLoaded} onCount={s => reportCount('recovery', revision, s)} />
    <div className="today-grid">
      <Queue title={t('逾期')} icon={Clock} {...queue('overdue')} onCount={s => reportCount('overdueTasks', revision, s)} />
      <Queue title={t('待我验收')} icon={CircleCheck} revision={taskRevision} row={taskRow}
        load={() => list<Task>('/tasks?view=in_review')} more={() => openTask(undefined, 'in_review')}
        onLoaded={markLoaded} onCount={s => reportCount('inReview', revision, s)} />
      <Queue title={t('未处理的严重事件')} icon={BellRing} revision={revision}
        load={() => list<Incident>('/events?severity=critical&handlingStatus=new')} more={() => openEvent()}
        onLoaded={markLoaded} onCount={s => reportCount('incidents', revision, s)}
        row={ev => ({ id: ev.id, label: eventSummary(ev), open: () => openEvent(ev.id) })} />
      <Queue title={t('执行中')} icon={Activity} {...execQueue('running')} onCount={s => reportCount('running', revision, s)} />
      <Queue title={t('人工处理中')} icon={User} {...execQueue('manual')} onCount={s => reportCount('manual', revision, s)} />
      <Queue title={t('今日截止')} icon={CalendarDays} {...queue('today')} onCount={s => reportCount('today', revision, s)} />
      <Queue title={t('待办')} icon={ListChecks} {...queue('todo')} onCount={s => reportCount('todo', revision, s)} />
      <RenewalsQueue revision={revision} openAsset={openAsset} openRenewals={openRenewals}
        onCount={s => reportCount('renewals', revision, s)}
        onLoaded={markLoaded} onOverdueCount={s => reportCount('overdueAssets', revision, s)} />
    </div>
    {/* 执行与验收始终可从顶部进入，其余空栏保留紧凑的筛选入口。 */}
    {[current.overdueTasks, current.incidents, current.today, current.renewals].includes(0) &&
      <nav className="card today-empty" aria-label={t('暂无事项')}>
        <span>{t('暂无事项')}</span>
        {current.overdueTasks === 0 && <button onClick={() => openTask(undefined, 'overdue')}>{t('逾期')}</button>}
        {current.incidents === 0 && <button onClick={() => openEvent()}>{t('未处理的严重事件')}</button>}
        {current.today === 0 && <button onClick={() => openTask(undefined, 'today')}>{t('今日截止')}</button>}
        {current.renewals === 0 && <button onClick={() => openRenewals('next30')}>{t('近期续费（30 天内）')}</button>}
      </nav>}
    {guide && <section className="card today-guide" tabIndex={-1}>
      <div className="today-guide-head">
        <strong>{t('试一试：收录 → 任务 → 交付 → 验收')}</strong>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => toggleGuide(false)}>{t('收起')}</button>
      </div>
      <p>{t('在下方收录“整理本周周报”，查看记录并转为待办。打开任务，自己完成或指派给 Agent。填好交付说明并提交验收，再到协作面板通过或退回。')}</p>
    </section>}
    <QuickCapture {...props} onCaptured={() => toggleGuide(false)} refreshMeta={() => { props.refreshMeta(); refresh(n => n+1) }} />
    <MyViewsSection revision={revision} onOpenView={props.openView} onOpenItem={props.openViewItem} />
  </div>
}
