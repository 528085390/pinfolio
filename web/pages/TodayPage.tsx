import { useEffect, useState } from 'react'
import { ArrowUpRight, BellRing, CalendarClock, CalendarDays, CircleCheck, Clock, ListChecks, RefreshCw } from 'lucide-react'
import { request } from '../lib/api'
import { t } from '../lib/i18n'
import { HOME_KEY, readHome, type Page } from '../lib/paths'
import { eventSummary, taskState } from '../lib/workflow'
import { QuickCapture, type Attempt } from './InboxPage'
import '../styles/today.css'

type Props = {
  attempts: Map<string, Attempt>
  refreshMeta: () => void
  navigate: (page: Page) => void
  openTask: (id?: number, view?: string) => void
  openEvent: (id?: number) => void
  openAsset: (id: number) => void
  openNote: (id: number) => void
}
type Task = { id: number; title: string; status: string; dueAt?: string; dueDate?: string }
type Incident = { id: number; type: string; summary: string }
type Renewal = { id: number; name: string; due: string }
type Row = { id: number; label: string; meta?: string; open: () => void }
type Feed<T> = {
  title: string; icon: typeof Clock; load: () => Promise<T[]>; row: (item: T) => Row
  more: () => void; revision: number
}

// 分栏独立加载，接口失败时不把错误显示成空队列。
function Queue<T>({ title, icon: Icon, load, row, more, revision }: Feed<T>) {
  const [items, setItems] = useState<T[]>()
  const [failed, setFailed] = useState(false)
  const [retry, refresh] = useState(0)
  useEffect(() => {
    let active = true
    setFailed(false)
    setItems(undefined)
    load().then(result => { if (active) setItems(result) }).catch(() => { if (active) setFailed(true) })
    return () => { active = false }
  }, [revision, retry])
  return <section className="card today-queue">
    <h3><button onClick={more}><Icon size={17} />{title}<ArrowUpRight size={15} /></button></h3>
    {failed ? <button className="btn btn-sm" onClick={() => refresh(n => n+1)}>{t('加载失败，重试')}</button>
      : !items ? <span role="status">{t('加载中…')}</span>
      : !items.length ? <span className="muted">{t('暂无事项')}</span>
      : items.slice(0, 5).map(row).map(item => <button key={item.id} className="today-entry" onClick={item.open}>
        <span>{item.label}</span><small>#{item.id} {item.meta}</small>
      </button>)}
  </section>
}

const list = async <T,>(path: string) => (await request<{ items: T[] }>(path + '&limit=5')).items
const guideKey = 'pinboard-workflow-guide'
function guideVisible() {
  try { return localStorage.getItem(guideKey) !== 'skip' } catch { return true }
}

export default function TodayPage(props: Props) {
  const { navigate, openTask, openEvent, openAsset } = props
  const [revision, refresh] = useState(0)
  const [guide, showGuide] = useState(guideVisible)
  const [home, setHome] = useState(readHome)
  const taskRow = (task: Task) => ({
    id: task.id, label: task.title, open: () => openTask(task.id),
    meta: taskState(task.status) + ' · ' + (task.dueAt ? new Date(task.dueAt).toLocaleString() : task.dueDate || t('无截止时间')),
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
    {guide && <section className="card today-guide">
      <strong>{t('试一试：收录 → 任务 → 交付 → 验收')}</strong>
      <p>{t('在下方收录“整理本周周报”，查看记录并转为待办。打开任务，自己完成或指派给 Agent。填好交付说明并提交验收，再到协作面板通过或退回。')}</p>
    </section>}
    <QuickCapture {...props} refreshMeta={() => { props.refreshMeta(); refresh(n => n+1) }} />
    <div className="today-grid">
      <Queue title={t('今日截止')} icon={CalendarDays} revision={revision} row={taskRow}
        load={() => list<Task>('/tasks?view=today')} more={() => openTask(undefined, 'today')} />
      <Queue title={t('待我验收')} icon={CircleCheck} revision={revision} row={taskRow}
        load={() => list<Task>('/tasks?view=in_review')} more={() => navigate('collab')} />
      <Queue title={t('未处理的严重事件')} icon={BellRing} revision={revision}
        load={() => list<Incident>('/events?severity=critical&handlingStatus=new')} more={() => openEvent()}
        row={ev => ({ id: ev.id, label: eventSummary(ev), open: () => openEvent(ev.id) })} />
      <Queue title={t('逾期')} icon={Clock} revision={revision} row={taskRow}
        load={() => list<Task>('/tasks?view=overdue')} more={() => openTask(undefined, 'overdue')} />
      <Queue title={t('待办')} icon={ListChecks} revision={revision} row={taskRow}
        load={() => list<Task>('/tasks?status=todo')} more={() => navigate('tasks')} />
      <Queue title={t('近期续费（30 天内）')} icon={CalendarClock} revision={revision}
        load={async () => (await Promise.all(['week', 'month'].map(b => list<Renewal>('/renewals?bucket=' + b)))).flat()}
        more={() => navigate('assets')} row={r => ({ id: r.id, label: r.name, meta: r.due, open: () => openAsset(r.id) })} />
    </div>
  </div>
}
