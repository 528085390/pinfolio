import { useEffect, useRef, useState } from 'react'
import { Check, RefreshCw, ShieldAlert, X } from 'lucide-react'
import { request } from '../lib/api'
import { Spinner } from '../components/ui'
import { t } from '../lib/i18n'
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
  const [rejectReasons, setRejectReasons] = useState<Record<number, string>>({})
  const [noteTaskId, setNoteTaskId] = useState('')
  const [noteBody, setNoteBody] = useState('')
  const [noteTaskVersion, setNoteTaskVersion] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const serial = useRef(0)
  const mounted = useRef(true)

  async function loadAll() {
    const n = ++serial.current
    setError('')
    const qs = new URLSearchParams()
    if (agentFilter.trim()) qs.set('agentId', agentFilter.trim())
    if (taskFilter.trim()) qs.set('taskId', taskFilter.trim())
    const suffix = qs.toString() ? '?' + qs.toString() : ''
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
    } catch {
      if (n === serial.current && mounted.current) setError(t('操作冲突，请刷新后重试。'))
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

  return <div className="page-wide ib-page collab-page">
    <div className="proj-toolbar">
      <div className="collab-filters">
        <input className="input" placeholder={t('按 Agent ID 筛选')} value={agentFilter} onChange={e => setAgentFilter(e.target.value)} />
        <input className="input" placeholder={t('按任务 ID 筛选')} value={taskFilter} onChange={e => setTaskFilter(e.target.value)} />
        <button className="btn btn-sm" disabled={busy} onClick={() => void loadAll()}>{t('筛选')}</button>
        {(agentFilter || taskFilter) && <button className="btn btn-ghost btn-sm" onClick={() => { setAgentFilter(''); setTaskFilter('') }}>{t('清空')}</button>}
      </div>
      <button className="btn btn-sm" disabled={busy} onClick={() => void loadAll()}><RefreshCw size={14} />{t('刷新面板')}</button>
    </div>

    {error && <div className="proj-warn" role="alert" style={{ marginBottom: 12 }}>{error}</div>}
    {!overview ? <Spinner /> : <>
      <div className="collab-grid">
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
                  onClick={() => openTask(tk.id)}>#{tk.id} · {tk.title} ({tk.status})</button>)}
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
                  ) : <span>{item.resultNote.status === 'unavailable' ? t('成果便签不可用') : t('无成果便签')}</span>}
                </div>
                {item.deliverySummary && <div>{item.deliverySummary}</div>}
                <div className="proj-form-inline">
                  <input className="input" placeholder={t('退回理由（必填）')} value={rejectReasons[item.id] ?? ''}
                    onChange={e => setRejectReasons(old => ({ ...old, [item.id]: e.target.value }))} />
                  <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => void act(async () => {
                    await request('/tasks/' + item.id + '/approve', { method: 'POST', body: JSON.stringify({ version: item.version }) })
                  })}><Check size={14} />{t('通过验收')}</button>
                  <button className="btn btn-sm" disabled={busy || !(rejectReasons[item.id] ?? '').trim()} onClick={() => void act(async () => {
                    await request('/tasks/' + item.id + '/reject', { method: 'POST', body: JSON.stringify({ version: item.version, reason: rejectReasons[item.id] }) })
                    setRejectReasons(old => ({ ...old, [item.id]: '' }))
                  })}><X size={14} />{t('退回修改')}</button>
                </div>
              </div>)}
          </div>
        </section>

        <section className="proj-card">
          <h4 style={{ margin: 0 }}>{t('上一次写入究竟成功没有')}</h4>
          <div className="collab-scroll">
            {!overview.receipts.length ? <div className="muted">{t('暂无写入回执')}</div> :
              overview.receipts.map(r => <div className="collab-item" key={r.id}>
                <div className="collab-row">
                  <strong>{r.action}</strong>
                  <span className={'proj-badge ' + (r.outcome === 'committed' ? 'proj-badge-ok' : 'proj-badge-high')}>
                    {r.outcome === 'committed' ? t('已提交') : r.outcome === 'conflict' ? t('冲突') : t('失败')} ({r.status})
                  </span>
                </div>
                <div className="collab-meta">
                  <span>{r.agentName}</span>
                  {r.resourceId && <span>#{r.resourceId}</span>}
                  {r.version && <span>v{r.version}</span>}
                  <span>{new Date(r.occurredAt).toLocaleString()}</span>
                </div>
              </div>)}
          </div>
        </section>
      </div>

      <section className="proj-card" style={{ marginTop: 14 }}>
        <div className="proj-head">
          <strong>{t('追加进度备注')}</strong>
          <small className="muted">{t('首版仅建议不执行任何命令')}</small>
        </div>
        <form className="proj-form-inline" onSubmit={e => {
          e.preventDefault()
          void act(async () => {
            await request('/tasks/' + noteTaskId.trim() + '/notes', {
              method: 'POST',
              body: JSON.stringify({ version: Number(noteTaskVersion), body: noteBody }),
            })
            setNoteBody('')
            setNoteTaskVersion('')
          })
        }}>
          <input className="input" required placeholder={t('按任务 ID 筛选')} value={noteTaskId} onChange={e => setNoteTaskId(e.target.value)} />
          <input className="input" required placeholder="version" value={noteTaskVersion} onChange={e => setNoteTaskVersion(e.target.value)} />
          <input className="input" required maxLength={4000} placeholder={t('输入纯文本进度备注（不含附件）')} value={noteBody} onChange={e => setNoteBody(e.target.value)} />
          <button className="btn btn-primary btn-sm" disabled={busy || !noteTaskId.trim() || !noteTaskVersion.trim() || !noteBody.trim()}>{t('保存备注')}</button>
        </form>
      </section>

      <div className="collab-tabs">
        <button className="btn btn-sm" aria-pressed={tab === 'activities'} onClick={() => setTab('activities')}>{t('业务进度流')}</button>
        <button className="btn btn-sm" aria-pressed={tab === 'audit'} onClick={() => setTab('audit')}>{t('安全审计流')}</button>
        <button className="btn btn-sm" aria-pressed={tab === 'proposals'} onClick={() => setTab('proposals')}>{t('结构化建议')} ({overview.openProposalCount})</button>
      </div>

      <div className="proj-card" style={{ marginTop: 10 }}>
        {tab === 'activities' && (!activities?.items.length ? <div className="muted">{t('暂无进度记录')}</div> :
          <div className="collab-scroll">
            {activities.items.map(a => <div className="collab-item" key={a.id}>
              <div className="collab-row">
                <strong>#{a.taskId} · {a.taskTitle} · {a.action}</strong>
                <span className="proj-badge">v{a.taskVersion}</span>
              </div>
              <div className="collab-meta">
                <span>{a.actorName} ({a.actorKind})</span>
                <span>{a.toStatus}</span>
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
                <strong>{a.action}</strong>
                <span className={'proj-badge ' + (a.status < 400 ? 'proj-badge-ok' : 'proj-badge-high')}>{a.status}</span>
              </div>
              <div className="collab-meta">
                <span>{a.agentName}</span>
                {a.resourceId && <span>#{a.resourceId}</span>}
                {a.version && <span>v{a.version}</span>}
                <span>{a.requestId}</span>
                <span>{new Date(a.occurredAt).toLocaleString()}</span>
              </div>
            </div>)}
          </div>)}

        {tab === 'proposals' && (!proposals?.items.length ? <div className="muted">{t('暂无建议')}</div> :
          <div className="collab-scroll">
            {proposals.items.map(p => <div className="collab-item" key={p.id}>
              <div className="collab-row">
                <strong><ShieldAlert size={14} /> #{p.id} · {p.actionType}</strong>
                <span className={'proj-badge ' + (p.riskLevel === 'high' ? 'proj-badge-high' : '')}>
                  {t('风险_' + p.riskLevel)} · {t('建议状态_' + p.status)}
                </span>
              </div>
              <div>{p.summary}</div>
              <div className="collab-meta">
                <span>{p.actorName}</span>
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
      </div>
    </>}
  </div>
}
