import { useLayoutEffect, useState } from 'react'
import { Unlink } from 'lucide-react'
import { request } from '../lib/api'
import { t } from '../lib/i18n'
import { executionStateLabel, taskPriorities, taskState } from '../lib/workflow'
import { taskExecutionStates, type TaskExecutionCounts } from '../../shared/kettu'
import { TaskExecutionBadges } from '../components/TaskExecutionBadges'
import { assignee, deadline, taskStatuses, useAssignees, type Task } from './TasksPage'

export type Progress = Record<'todo' | 'doing' | 'in_review' | 'done' | 'cancelled' | 'blocked', number>
type Page = { items: Task[]; total: number; nextCursor: string | null }

export function ProjectProgress({ counts, execution }: { counts: Progress; execution: TaskExecutionCounts }) {
  const total = counts.todo + counts.doing + counts.in_review + counts.done
  return <div className="proj-progress">
    <div className="proj-form-inline">
      <strong>{t('执行阶段')}</strong>
      {(['recovery', 'running', 'queued', 'manual', 'awaiting_review'] as const).map(key =>
        <span key={key} data-execution={key}
          className={'proj-badge' + (key === 'recovery' && execution[key] ? ' proj-badge-high' : '')}>
          {executionStateLabel(key)} {execution[key]}
        </span>)}
    </div>
    <strong>{t('已完成 / 非取消任务')} · {counts.done} / {total}</strong>
    <progress aria-label={t('已完成 / 非取消任务')} max={total || 1} value={counts.done} />
    <div className="proj-form-inline">
      <strong>{t('业务状态')}</strong>
      {Object.entries(counts).map(([key, n]) => <span key={key} className="proj-badge" data-status={key}>
        {key === 'blocked' ? t('其中受阻') : taskState(key)} {n}</span>)}
    </div>
  </div>
}

function TaskRow({ task, open }: { task: Task; open: (id: number) => void }) {
  return <button className="proj-task-row" onClick={() => open(task.id)}>
    <strong>#{task.id} · {task.title}</strong>
    <span className="ib-meta">
      <TaskExecutionBadges task={task} />
      <span className="ib-source">{taskState(task.status)}</span>
      <span className={task.priority === 'high' ? 'ib-high' : ''}>{taskPriorities()[task.priority]}</span>
      <span className={task.overdue ? 'ib-high' : ''}>{task.overdue && t('逾期')} {deadline(task) || t('无截止时间')}</span>
      <span>{assignee(task)}</span>
      {task.blocked && <span className="ib-high">{t('前置任务未完成')} · {task.blocker}</span>}
    </span>
  </button>
}

const defaults = { status: '', execution: '', priority: '', view: '', assignee: '', q: '' }
type QueueProps = { projectId: number; revision: number; open: (id: number) => void }

export function ProjectPriority({ projectId, revision, open }: QueueProps) {
  const [next, setNext] = useState<Task>()
  const [failed, fail] = useState(false)
  const [epoch, retry] = useState(0)
  const url = '/tasks?projectId=' + projectId
  useLayoutEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    fail(false)
    setNext(undefined)
    request<Page>(url + '&view=next&limit=1', { signal }).then(p => {
      if (!signal.aborted) setNext(p.items[0])
    }).catch(() => { if (!signal.aborted) fail(true) })
    return () => controller.abort()
  }, [url, revision, epoch])
  if (failed) return <button className="btn" onClick={() => retry(n => n + 1)}>{t('加载失败，重试')}</button>
  return next ? <div className="proj-next">
    <div className="proj-form-inline">
      <h4>{t('优先任务')}</h4>
      <button className="btn btn-sm" onClick={() => document.querySelector('.proj-tasks')?.scrollIntoView()}>{t('查看任务')}</button>
    </div>
    <TaskRow task={next} open={open} />
  </div> : null
}

export function ProjectTasks({ projectId, revision, busy, unlink, open }: QueueProps & {
  busy: boolean; unlink: (id: number) => void
}) {
  const [filters, set] = useState(defaults)
  const [page, setPage] = useState<Page>()
  const [cursor, more] = useState('')
  const [failed, fail] = useState(false)
  const [epoch, retry] = useState(0)
  const { agents, failed: agentsFailed } = useAssignees(false)
  const url = '/tasks?projectId=' + projectId
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(filters)) {
    if (key === 'status' && value === 'blocked') params.set('blocked', 'true')
    else if (value.trim()) params.set(key, value.trim())
  }
  const query = url + '&' + params
  useLayoutEffect(() => { more(''); setPage(undefined) }, [query, revision, epoch])
  useLayoutEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    fail(false)
    const timer = setTimeout(async () => {
      try {
        const data = await request<Page>(query + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''), { signal })
        if (!signal.aborted) setPage(old => cursor && old ? { ...data, items: old.items.concat(data.items) } : data)
      } catch { if (!signal.aborted) fail(true) }
    }, filters.q ? 180 : 0)
    return () => { clearTimeout(timer); controller.abort() }
  }, [query, revision, cursor, epoch])
  const choices = [
    ['status', t('全部状态'), { ...taskStatuses(), blocked: t('受阻') }],
    ['execution', t('全部执行阶段'), Object.fromEntries(taskExecutionStates.map(key => [key, executionStateLabel(key)]))],
    ['priority', t('全部优先级'), taskPriorities()],
    ['view', t('全部截止时间'), { today: t('今天'), overdue: t('逾期'), undated: t('无截止时间') }],
    ['assignee', t('全部负责人'), { owner: t('自己'), ...Object.fromEntries(agents.map(a => [a.id, a.name + ' #' + a.id])) }],
  ] as const

  return <section className="proj-group proj-tasks">
    <h4>{t('任务')} ({page?.total ?? '…'})</h4>
    <div className="proj-form-inline">
      <input className="input" type="search" aria-label={t('搜索标题或说明')} placeholder={t('搜索标题或说明')}
        maxLength={200} value={filters.q} onChange={e => set({ ...filters, q: e.target.value })} />
      {choices.map(([key, label, options]) => <select key={key} name={key} className="input" aria-label={label} value={filters[key]}
        onChange={e => set({ ...filters, [key]: e.target.value })}>
        <option value="">{label}</option>
        {Object.entries(options).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
      </select>)}
      <button className="btn btn-sm" onClick={() => set(defaults)}>{t('清空筛选')}</button>
    </div>
    {agentsFailed && <div role="alert">{t('负责人列表加载失败')}</div>}
    {failed && <button className="btn" onClick={() => retry(n => n+1)}>{t('加载失败，重试')}</button>}
    {page?.items.map(task => <div className="proj-link-row" key={task.id}>
      <TaskRow task={task} open={open} />
      <button className="btn btn-sm" disabled={busy} onClick={() => unlink(task.id)}><Unlink size={13} />{t('解除关联')}</button>
    </div>)}
    {page?.nextCursor && <button className="btn btn-sm" onClick={() => more(page.nextCursor!)}>{t('加载更多')}</button>}
  </section>
}
