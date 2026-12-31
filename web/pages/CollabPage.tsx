import { useEffect, useRef, useState } from 'react'
import { Check, RefreshCw, ShieldAlert, X } from 'lucide-react'
import { request } from '../lib/api'
import { Spinner } from '../components/ui'
import { t } from '../lib/i18n'
import { actionLabel, confirmTaskApproval, deliveryStageLabel, taskState } from '../lib/workflow'
import '../styles/inbox.css'
import '../styles/projects.css'

type Overview = {
  agents: Array<{
    id: number
    name: string
    state: 'active' | 'revoked' | 'expired'
    lastActivityAt: string | null
    activeTasks: Array<{ id: number; title: string; status: string; version: number }>
  }>
  ownerActiveTasks: Array<{ id: number; title: string; status: string; version: number }>
  reviewQueue: Array<{
    id: number
    title: string
    priority: string
    version: number
    assigneeName: string
    deliverySummary: string | null
    resultNote: { status: 'none' | 'available' | 'unavailable'; id?: number }
    submittedAt: string | null
  }>
  receipts: Array<{
    id: number
    agentName: string
    action: string
    resourceId: number | null
    status: number
    outcome: 'committed' | 'conflict' | 'failed'
    requestId: string
    version: number | null
    occurredAt: number
  }>
  deliveryIssues?: Array<{
    attemptId: number
    taskId: number
    taskTitle: string
    taskStatus: string
    queueState: string
    agentId: number | null
    agentName: string
    attemptNo: number
    attemptState: string
    externalRunId: string | null
    operationId: string | null
    kettuStatus: string
    deliveryStage: string | null
    deliveryError: string | null
    deliveryFailedAt: string | null
    lastHeartbeat: string
    leaseUntil: string
    issueKind: 'delivery_blocked' | 'delivered_unconfirmed'
  }>
  openProposalCount: number
}

type Activity = {
  id: number
  taskId: number
  taskTitle: string
  currentTaskVersion: number
  actorKind: string
  actorName: string
  action: string
  toStatus: string
  summary: string
  taskVersion: number
  requestId: string
  createdAt: string
}

type AuditItem = {
  id: number
  agentId: number | null
  agentName: string
  action: string
  resourceId: number | null
  status: number
  version: number | null
  requestId: string
  occurredAt: number
}

type Proposal = {
  id: number
  taskId: number | null
  projectId: number | null
  actorName: string
  actionType: string
  riskLevel: 'low' | 'medium' | 'high'
  summary: string
  evidenceRefs: Array<{ kind: string; id: string; label?: string }>
  status: 'open' | 'acknowledged' | 'dismissed'
  version: number
  createdAt: string
}

type Page<T> = { items: T[]; nextCursor: string | null }
type Tab = 'activities' | 'audit' | 'proposals'

export type CollabPageProps = {
  openTask: (id: number) => void
  openNote: (id: number) => void
}

export default function CollabPage({ openTask, openNote }: CollabPageProps) {
  const [overview, setOverview] = useState<Overview>()
  const [tab, setTab] = useState<Tab>('activities')
  const [activities, setActivities] = useState<Page<Activity>>()
  const [audit, setAudit] = useState<Page<AuditItem>>()
  const [proposals, setProposals] = useState<Page<Proposal>>()
  const [agentFilter, setAgentFilter] = useState('')
  const [taskFilter, setTaskFilter] = useState('')
  const [filtered, setFiltered] = useState(false)
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'failed'>('loading')
  const applied = useRef('')
  const [rejectReasons, setRejectReasons] = useState<Record<number, string>>({})
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const serial = useRef(0)
  const mounted = useRef(true)

  function applyFilters(agentId: string, taskId: string) {
    const qs = new URLSearchParams()
    if (agentId.trim()) qs.set('agentId', agentId.trim())
    if (taskId.trim()) qs.set('taskId', taskId.trim())
    setAgentFilter(agentId.trim())
    setTaskFilter(taskId.trim())
    setFiltered(qs.size > 0)
    applied.current = qs.size ? '?' + qs.toString() : ''
    void loadAll()
  }

  async function loadAll() {
    if (!mounted.current) return
    const n = ++serial.current
    // 异步写入完成后的刷新也只读最新已应用条件，避免带回清空前的输入。
    const suffix = applied.current
    setError('')
    setLoadState('loading')
    try {
      const [ov, acts, aud, props] = await Promise.all([
        request<Overview>('/collab/overview'),
        request<Page<Activity>>('/collab/activities' + suffix),
        request<Page<AuditItem>>('/collab/audit' + suffix),
        request<Page<Proposal>>('/collab/proposals' + suffix),
      ])
      if (n !== serial.current || !mounted.current) return
      setOverview(ov)
      setActivities(acts)
      setAudit(aud)
      setProposals(props)
      setLoadState('ready')
    } catch {
      if (n === serial.current && mounted.current) setLoadState('failed')
    }
  }

  useEffect(() => {
    mounted.current = true
    void loadAll()
    return () => {
      mounted.current = false
      serial.current += 1
    }
  }, [])

  async function act(fn: () => Promise<void>, fallback = t('操作冲突，请刷新后重试。')) {
    setBusy(true)
    setError('')
    try {
      await fn()
      await loadAll()
    } catch (e) {
      if (!mounted.current) return
      const status = (e as { status?: number }).status
      setError(status === 409 ? fallback : t('未能保存，请检查输入和权限。'))
    } finally { if (mounted.current) setBusy(false) }
  }

  return <div className="page page-wide ib-page collab-page">
    <div className="proj-toolbar">
      <div className="collab-filters">
        <input className="input" placeholder={t('按 Agent ID 筛选')} value={agentFilter} onChange={e => setAgentFilter(e.target.value)} />
        <input className="input" placeholder={t('按任务 ID 筛选')} value={taskFilter} onChange={e => setTaskFilter(e.target.value)} />
        <button className="btn btn-sm" disabled={busy} onClick={() => applyFilters(agentFilter, taskFilter)}>{t('筛选')}</button>
        {(filtered || agentFilter || taskFilter) && <button className="btn btn-ghost btn-sm" onClick={() => applyFilters('', '')}>{t('清空')}</button>}
      </div>
      <button className="btn btn-sm" disabled={busy} onClick={() => applyFilters(agentFilter, taskFilter)}><RefreshCw size={14} />{t('刷新面板')}</button>
    </div>

    {error && <div className="proj-warn" role="alert" style={{ marginBottom: 12 }}>{error}</div>}
    {loadState === 'failed' && <button className="btn btn-sm" onClick={() => void loadAll()}>{t('加载失败，重试')}</button>}
    {!overview && loadState === 'loading' && <Spinner />}
    {overview && <>
      <div className="collab-grid">
        <section className="proj-card">
          <h4 style={{ margin: 0 }}>{t('哪些结果等我验收')} ({overview.reviewQueue.length})</h4>
          <div className="collab-scroll">
            {!overview.reviewQueue.length ? <div className="muted">{t('暂无待验收任务')}</div> :
              overview.reviewQueue.map(item => <div className="collab-item" key={item.id}>
                <div className="collab-row">
                  <button className="btn btn-ghost btn-sm" onClick={() => openTask(item.id)}><strong>#{item.id} · {item.title}</strong></button>
                  <span className="proj-badge">v{item.version}</span>
                </div>
                <div className="collab-meta">
                  <span>{item.assigneeName}</span>
                  {item.resultNote.status === 'available' && item.resultNote.id ? (
                    <button className="btn btn-ghost btn-sm" onClick={() => openNote(item.resultNote.id!)}>#{item.resultNote.id}</button>
                  ) : item.resultNote.status === 'unavailable'
                    ? <span className="proj-warn" role="alert">{t('成果便签不可用，请在验收前核实交付内容。')}</span>
                    : <span>{t('无成果便签')}</span>}
                </div>
                {item.deliverySummary && <div className="collab-delivery">{item.deliverySummary}</div>}
                <div className="proj-form-inline">
                  <input className="input" placeholder={t('退回理由（必填）')} value={rejectReasons[item.id] ?? ''}
                    onChange={e => setRejectReasons(old => ({ ...old, [item.id]: e.target.value }))} />
                  <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => {
                    if (!confirmTaskApproval(item.resultNote)) return
                    void act(async () => {
                      await request('/tasks/' + item.id + '/approve', { method: 'POST', body: JSON.stringify({ version: item.version }) })
                    })
                  }}><Check size={14} />{t('通过验收')}</button>
                  <button className="btn btn-sm" disabled={busy || !(rejectReasons[item.id] ?? '').trim()} onClick={() => void act(async () => {
                    await request('/tasks/' + item.id + '/reject', { method: 'POST', body: JSON.stringify({ version: item.version, reason: rejectReasons[item.id] }) })
                    setRejectReasons(old => ({ ...old, [item.id]: '' }))
                  })}><X size={14} />{t('退回修改')}</button>
                </div>
              </div>)}
          </div>
        </section>

        <section className="proj-card">
          <h4 style={{ margin: 0 }}>{t('谁在做什么')}</h4>
          <div className="collab-scroll">
            {!overview.agents.length ? <div className="muted">{t('暂无活跃 Agent')}</div> :
              overview.agents.map(a => <div className="collab-item" key={a.id}>
                <div className="collab-row">
                  <strong>{a.name} #{a.id}</strong>
                  <span className={'proj-badge ' + (a.state === 'active' ? 'proj-badge-ok' : 'proj-badge-high')}>
                    {a.state === 'active' ? t('活跃') : a.state === 'revoked' ? t('已撤销') : t('已过期')}
                  </span>
                </div>
                {a.activeTasks.map(tk => <button key={tk.id} className="btn btn-ghost btn-sm" style={{ justifyContent: 'flex-start' }}
                  onClick={() => openTask(tk.id)}>#{tk.id} · {tk.title} ({taskState(tk.status)})</button>)}
                {a.lastActivityAt && <div className="collab-meta">{new Date(a.lastActivityAt).toLocaleString()}</div>}
              </div>)}
            {!!overview.ownerActiveTasks.length && <div className="collab-item">
              <strong>{t('所有者当前任务')} ({overview.ownerActiveTasks.length})</strong>
              {overview.ownerActiveTasks.slice(0, 5).map(tk => <button key={tk.id} className="btn btn-ghost btn-sm" style={{ justifyContent: 'flex-start' }}
                onClick={() => openTask(tk.id)}>#{tk.id} · {tk.title}</button>)}
            </div>}
          </div>
        </section>

        <section className="proj-card">
          <h4 style={{ margin: 0 }}>{t('上一次写入究竟成功没有')}</h4>
          <div className="collab-scroll">
            {!overview.receipts.length ? <div className="muted">{t('暂无写入回执')}</div> :
              overview.receipts.map(r => <div className="collab-item" key={r.id}>
                <div className="collab-row">
                  <strong>{actionLabel(r.action)}</strong>
                  <span className={'proj-badge ' + (r.outcome === 'committed' ? 'proj-badge-ok' : 'proj-badge-high')}>
                    {r.outcome === 'committed' ? t('已提交') : r.outcome === 'conflict' ? t('冲突') : t('失败')} ({r.status})
                  </span>
                </div>
                <div className="collab-meta">
                  <span>{r.agentName}</span><details><summary>{t('审计字段')}</summary><code>{r.action} · {r.requestId}</code></details>
                  {r.resourceId && <span>#{r.resourceId}</span>}
                  {r.version && <span>v{r.version}</span>}
                  <span>{new Date(r.occurredAt).toLocaleString()}</span>
                </div>
              </div>)}
          </div>
        </section>
      </div>

      {!!overview.deliveryIssues?.length && <section className="proj-card" style={{ marginTop: 12 }}>
        <h4 style={{ margin: 0 }}>{t('回传阻塞与待对账')} ({overview.deliveryIssues.length})</h4>
        <div className="collab-scroll">
          {overview.deliveryIssues.map(issue => <div className="collab-item" key={issue.attemptId}>
            <div className="collab-row">
              <button className="btn btn-ghost btn-sm" onClick={() => openTask(issue.taskId)}>
                <strong>#{issue.taskId} · {issue.taskTitle}</strong>
              </button>
              <span className="proj-badge proj-badge-high">
                {issue.issueKind === 'delivery_blocked' ? t('交付阻塞（待对账）') : t('暂未确认 / 等待恢复')}
              </span>
            </div>
            <div className="collab-meta">
              <span>{issue.agentName} · #{issue.attemptNo}</span>
              {issue.deliveryStage && <span>{deliveryStageLabel(issue.deliveryStage)}</span>}
              {issue.deliveryError && <code>{issue.deliveryError}</code>}
              <span>{t('租约到期')} {new Date(issue.leaseUntil).toISOString().slice(0, 19).replace('T', ' ')} UTC</span>
            </div>
          </div>)}
        </div>
      </section>}

      <ProgressForm refresh={loadAll} />

      <div className="collab-tabs">
        <button className="btn btn-sm" aria-pressed={tab === 'activities'} onClick={() => setTab('activities')}>{t('业务进度流')}</button>
        <button className="btn btn-sm" aria-pressed={tab === 'audit'} onClick={() => setTab('audit')}>{t('安全审计流')}</button>
        <button className="btn btn-sm" aria-pressed={tab === 'proposals'} onClick={() => setTab('proposals')}>{t('结构化建议')} ({overview.openProposalCount})</button>
      </div>

      {loadState === 'loading' ? <Spinner /> : loadState === 'ready' && <div className="proj-card" style={{ marginTop: 10 }}>
        {tab === 'activities' && (!activities?.items.length ? <div className="muted">{t('暂无进度记录')}</div> :
          <div className="collab-scroll">
            {activities.items.map(a => <div className="collab-item" key={a.id}>
              <div className="collab-row">
                <strong>#{a.taskId} · {a.taskTitle} · {actionLabel(a.action)}</strong>
                <span className="proj-badge">v{a.taskVersion}</span>
              </div>
              <div className="collab-meta">
                <span>{a.actorKind === 'owner' ? t('自己') : a.actorName}</span>
                <details><summary>{t('审计字段')}</summary><code>{a.action} · {a.requestId}</code></details>
                <span>{taskState(a.toStatus)}</span>
                <span>{new Date(a.createdAt).toLocaleString()}</span>
                <button className="btn btn-ghost btn-sm" onClick={() => openTask(a.taskId)}>{t('打开任务')}</button>
              </div>
              {a.summary && <div>{a.summary}</div>}
            </div>)}
          </div>)}

        {tab === 'audit' && (!audit?.items.length ? <div className="muted">{t('暂无审计记录')}</div> :
          <div className="collab-scroll">
            {audit.items.map(a => <div className="collab-item" key={a.id}>
              <div className="collab-row">
                <strong>{actionLabel(a.action)}</strong>
                <span className={'proj-badge ' + (a.status < 400 ? 'proj-badge-ok' : 'proj-badge-high')}>{a.status}</span>
              </div>
              <div className="collab-meta">
                <span>{a.agentName}</span>
                {a.resourceId && <span>#{a.resourceId}</span>}
                {a.version && <span>v{a.version}</span>}
                <code>{a.action}</code><span>{a.requestId}</span>
                <span>{new Date(a.occurredAt).toLocaleString()}</span>
              </div>
            </div>)}
          </div>)}

        {tab === 'proposals' && (!proposals?.items.length ? <div className="muted">{t('暂无建议')}</div> :
          <div className="collab-scroll">
            {proposals.items.map(p => <div className="collab-item" key={p.id}>
              <div className="collab-row">
                <strong><ShieldAlert size={14} /> #{p.id} · {actionLabel(p.actionType)}</strong>
                <span className={'proj-badge ' + (p.riskLevel === 'high' ? 'proj-badge-high' : '')}>
                  {({ low: t('低风险'), medium: t('中风险'), high: t('高风险') })[p.riskLevel]} · {({ open: t('待处理'), acknowledged: t('已知悉'), dismissed: t('已忽略') })[p.status]}
                </span>
              </div>
              <div>{p.summary}</div>
              <div className="collab-meta">
                <span>{p.actorName}</span>
                <details><summary>{t('审计字段')}</summary><code>{p.actionType}</code></details>
                {p.taskId && <button className="btn btn-ghost btn-sm" onClick={() => openTask(p.taskId!)}>#{p.taskId}</button>}
                {p.evidenceRefs.map((ref, idx) => <span key={idx} className="proj-badge">{ref.kind}:{ref.id}</span>)}
                <span>{new Date(p.createdAt).toLocaleString()}</span>
              </div>
              {p.status === 'open' && <div className="proj-form-inline">
                <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => void act(async () => {
                  await request('/collab/proposals/' + p.id + '/acknowledge', { method: 'POST', body: JSON.stringify({ version: p.version }) })
                })}>{t('已知悉')}</button>
                <button className="btn btn-sm" disabled={busy} onClick={() => void act(async () => {
                  await request('/collab/proposals/' + p.id + '/dismiss', { method: 'POST', body: JSON.stringify({ version: p.version }) })
                })}>{t('忽略建议')}</button>
              </div>}
            </div>)}
          </div>)}
      </div>}
    </>}
  </div>
}

type TaskChoice = { id: number; title: string; status: string; version: number }

function ProgressForm({ refresh }: { refresh: () => Promise<void> }) {
  const [page, setPage] = useState<Page<TaskChoice>>()
  const [task, select] = useState<TaskChoice>()
  const [drafts, setDrafts] = useState<Record<number, string>>({})
  const body = task ? drafts[task.id] ?? '' : ''
  function edit(text: string) {
    if (task) setDrafts(old => ({ ...old, [task.id]: text }))
  }
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)
  const [pending, setPending] = useState<RequestInit>()
  const [saved, setSaved] = useState(false)
  const closed = task?.status === 'done' || task?.status === 'cancelled'
  const locked = busy || !!pending

  async function load(cursor?: string, id?: number) {
    setBusy(true)
    setError('')
    try {
      if (id) {
        const latest = await request<TaskChoice>('/tasks/' + id)
        select(latest)
        setPage(old => old && { ...old, items: old.items.map(t => t.id === id ? latest : t) })
        setConflict(false)
      } else {
        const data = await request<Page<TaskChoice>>('/tasks?limit=50' + (cursor ? '&cursor=' + cursor : ''))
        setPage(old => cursor && old ? { ...data, items: old.items.concat(data.items) } : data)
      }
    } catch { setError(t('加载失败，重试')) }
    finally { setBusy(false) }
  }
  useEffect(() => { void load() }, [])

  async function post(init: RequestInit) {
    if (!task) return
    setBusy(true)
    setError('')
    setSaved(false)
    try {
      const receipt = await request<{ version: number; noteId: number }>('/tasks/' + task.id + '/notes', init)
      if (!receipt?.version || !receipt.noteId) throw new Error()
      setPending(undefined)
      select({ ...task, version: receipt.version })
      edit('')
      setSaved(true)
      await refresh()
    } catch (e) {
      const status = (e as { status?: number }).status
      if (!status || status === 408 || status >= 500) setPending(init)
      else {
        setPending(undefined)
        setConflict(status === 409)
        setError(status === 409 ? t('任务已变更，草稿已保留。请刷新记录并核对后再提交。') : t('未能保存，请检查输入和权限。'))
      }
    } finally { setBusy(false) }
  }

  return <section className="proj-card">
    <strong>{t('追加进度备注')}</strong>
    <form className="proj-form-inline" onSubmit={e => {
      e.preventDefault()
      if (!task || locked || conflict || closed || !body.trim()) return
      void post({ method: 'POST', headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({ version: task.version, body }) })
    }}>
      <select className="input" aria-label={t('选择任务')} required disabled={locked} value={task?.id ?? ''}
        onChange={e => {
          const id = Number(e.target.value)
          select(undefined); setSaved(false); setConflict(false); setError('')
          if (id) void load(undefined, id)
        }}>
        <option value="">{t('选择任务')}</option>
        {page?.items.map(row => <option key={row.id} value={row.id} disabled={['done','cancelled'].includes(row.status)}>
          #{row.id} · {taskState(row.status)} · {row.title}
        </option>)}
      </select>
      {page?.nextCursor && <button type="button" className="btn btn-sm" disabled={locked}
        onClick={() => void load(page.nextCursor!)}>{t('加载更多')}</button>}
      <input className="input" required maxLength={4000} disabled={locked || !task} placeholder={t('输入纯文本进度备注（不含附件）')}
        value={body} onChange={e => { edit(e.target.value); setSaved(false) }} />
      <button className="btn btn-primary btn-sm" disabled={locked || conflict || closed || !task || !body.trim()}>{t('保存备注')}</button>
    </form>
    {saved && <span role="status">{t('备注已保存')}</span>}
    {closed && <span role="alert">{t('任务已关闭，无法追加备注。')}</span>}
    {error && <div role="alert" className="proj-warn">{error}
      <button className="btn btn-sm" disabled={busy} onClick={() => void load(undefined, task?.id)}>{t('刷新记录')}</button>
    </div>}
    {pending && <div role="alert">{t('待核对，已保留本次请求。')}
      <button className="btn btn-sm" disabled={busy} onClick={() => void post(pending)}>{t('用原键重试')}</button>
    </div>}
  </section>
}
