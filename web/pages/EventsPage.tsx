import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, BellRing, CheckCircle2, ChevronRight, ListPlus, RefreshCw, X } from 'lucide-react'
import { request } from '../lib/api'
import { t } from '../lib/i18n'
import { Spinner } from '../components/ui'
import '../styles/inbox.css'
import '../styles/events.css'

type SourceInfo = { source: string; label: string; supported: boolean }
type EventHandling = { status: 'new' | 'acknowledged' | 'resolved'; version: number; updatedByActor: string; reason: string; updatedAt: string }
type LinkedTask = { linkId: number; taskId: number; title: string; status: string; priority: string; version: number; createdByActor: string; createdAt: string }
type EventItem = {
  id: number
  publishSeq: number
  type: string
  source: string
  sourceKey: string
  resourceKind: string
  resourceId: string
  occurredAt: string
  recordedAt: string
  severity: 'info' | 'warning' | 'critical'
  summary: string
  payload: Record<string, unknown>
  handling: EventHandling
  linkedTasks?: LinkedTask[]
}
type Page<T> = { items: T[]; nextCursor: string | null }

const handlingLabel = (s: string) => ({
  new: t('未处理'),
  acknowledged: t('已确认'),
  resolved: t('已解决'),
} as Record<string, string>)[s] ?? s

const severityLabel = (s: string) => ({
  info: t('信息'),
  warning: t('警告'),
  critical: t('严重'),
} as Record<string, string>)[s] ?? s

const sourceLabel = (s: string) => ({
  monitor: t('监控故障'),
  task: t('任务逾期'),
  backup: t('备份'),
  asset: t('资产到期'),
  host: t('主机指标'),
} as Record<string, string>)[s] ?? s

export default function EventsPage({
  focusId,
  onFocusDone,
  openTask,
  openMonitor,
}: {
  focusId?: number
  onFocusDone?: () => void
  openTask: (id: number) => void
  openMonitor: (id: number) => void
}) {
  const [sources, setSources] = useState<SourceInfo[]>([])
  const [items, setItems] = useState<EventItem[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [source, setSource] = useState('')
  const [type, setType] = useState('')
  const [severity, setSeverity] = useState('')
  const [handlingStatus, setHandlingStatus] = useState('')

  const [selectedId, setSelectedId] = useState<number | null>(focusId ?? null)
  const [detail, setDetail] = useState<EventItem | null>(null)
  const [detailError, setDetailError] = useState('')
  const [busy, setBusy] = useState(false)
  const [reason, setReason] = useState('')
  const [showConvert, setShowConvert] = useState(false)
  const [taskTitle, setTaskTitle] = useState('')
  const [taskDesc, setTaskDesc] = useState('')
  const [taskPriority, setTaskPriority] = useState<'low' | 'normal' | 'high'>('normal')

  const aliveRef = useRef(true)
  const listSerialRef = useRef(0)
  useEffect(() => {
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])

  useEffect(() => {
    if (focusId) {
      setSelectedId(focusId)
      onFocusDone?.()
    }
  }, [focusId, onFocusDone])

  const loadSources = useCallback(async () => {
    try {
      const res = await request<{ items: SourceInfo[] }>('/events/sources')
      if (aliveRef.current) setSources(res.items)
    } catch { /* ignore */ }
  }, [])

  const loadList = useCallback(async (next?: string) => {
    const seq = ++listSerialRef.current
    if (!next) { setLoading(true); setError('') }
    const params = new URLSearchParams()
    if (source) params.set('source', source)
    if (type) params.set('type', type)
    if (severity) params.set('severity', severity)
    if (handlingStatus) params.set('handlingStatus', handlingStatus)
    if (next) params.set('cursor', next)
    try {
      const res = await request<Page<EventItem>>('/events' + (params.toString() ? '?' + params.toString() : ''))
      if (!aliveRef.current || seq !== listSerialRef.current) return
      setItems(old => {
        if (!next) return res.items
        const seen = new Set(old.map(it => it.id))
        return [...old, ...res.items.filter(it => !seen.has(it.id))]
      })
      setCursor(res.nextCursor)
    } catch {
      if (aliveRef.current && seq === listSerialRef.current) setError(t('事件加载失败，请重试'))
    } finally {
      if (aliveRef.current && seq === listSerialRef.current) setLoading(false)
    }
  }, [source, type, severity, handlingStatus])

  const loadDetail = useCallback(async (id: number) => {
    setDetailError('')
    try {
      const res = await request<EventItem>('/events/' + id)
      if (!aliveRef.current) return
      setDetail(res)
      setTaskTitle(res.summary.slice(0, 200))
      setTaskDesc(`Source event #${res.id} (${res.type}): ${res.summary}`)
    } catch {
      if (aliveRef.current) setDetailError(t('事件详情加载失败'))
    }
  }, [])

  useEffect(() => { void loadSources() }, [loadSources])
  useEffect(() => { void loadList() }, [loadList])
  useEffect(() => {
    if (selectedId) {
      setDetail(null)
      setShowConvert(false)
      setReason('')
      void loadDetail(selectedId)
    }
  }, [selectedId, loadDetail])

  async function changeHandling(status: 'new' | 'acknowledged' | 'resolved') {
    if (!detail) return
    setBusy(true)
    setDetailError('')
    try {
      const updated = await request<EventHandling & { eventId: number }>('/events/' + detail.id + '/handling', {
        method: 'POST',
        body: JSON.stringify({ version: detail.handling.version, status, reason }),
      })
      if (!aliveRef.current) return
      setDetail(old => old ? { ...old, handling: updated } : old)
      setItems(old => old.map(it => it.id === detail.id ? { ...it, handling: updated } : it))
      setReason('')
    } catch (e) {
      if (!aliveRef.current) return
      const st = (e as { status?: number }).status
      setDetailError(
        st === 409 ? t('处置状态已被更新，请刷新后重试')
          : st === 400 ? t('处置更新失败，退回状态须填写理由')
            : t('处置更新失败，请重试'),
      )
    } finally {
      if (aliveRef.current) setBusy(false)
    }
  }

  async function convertToTask(e: React.FormEvent) {
    e.preventDefault()
    if (!detail) return
    setBusy(true)
    setDetailError('')
    try {
      await request('/events/' + detail.id + '/convert-to-task', {
        method: 'POST',
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({ title: taskTitle, description: taskDesc, priority: taskPriority }),
      })
      if (!aliveRef.current) return
      setShowConvert(false)
      await loadDetail(detail.id)
    } catch {
      if (aliveRef.current) setDetailError(t('转为待办失败，请重试'))
    } finally {
      if (aliveRef.current) setBusy(false)
    }
  }

  return (
    <div className="page-wide ib-page events-page">
      <div className="ev-sources" aria-label={t('事件来源状态')}>
        {sources.map(s => (
          <span key={s.source} className={`ev-source-pill ${s.supported ? 'is-on' : 'is-off'}`}>
            {sourceLabel(s.source)} · {s.supported ? t('已启用') : t('未支持')}
          </span>
        ))}
      </div>

      <div className="ev-filters">
        <select className="input" aria-label={t('来源')} value={source} onChange={e => setSource(e.target.value)}>
          <option value="">{t('全部来源')}</option>
          <option value="monitor">{t('监控故障')}</option>
          <option value="task">{t('任务逾期')}</option>
        </select>
        <select className="input" aria-label={t('类型')} value={type} onChange={e => setType(e.target.value)}>
          <option value="">{t('全部类型')}</option>
          <option value="monitor.incident.opened">monitor.incident.opened</option>
          <option value="monitor.incident.closed">monitor.incident.closed</option>
          <option value="task.overdue">task.overdue</option>
        </select>
        <select className="input" aria-label={t('严重级')} value={severity} onChange={e => setSeverity(e.target.value)}>
          <option value="">{t('全部级别')}</option>
          <option value="critical">{t('严重')}</option>
          <option value="warning">{t('警告')}</option>
          <option value="info">{t('信息')}</option>
        </select>
        <select className="input" aria-label={t('处置状态')} value={handlingStatus} onChange={e => setHandlingStatus(e.target.value)}>
          <option value="">{t('全部状态')}</option>
          <option value="new">{t('未处理')}</option>
          <option value="acknowledged">{t('已确认')}</option>
          <option value="resolved">{t('已解决')}</option>
        </select>
        <button className="btn btn-sm" onClick={() => void loadList()}>
          <RefreshCw size={14} /> {t('刷新')}
        </button>
      </div>

      <div className="ev-layout">
        <div className="ev-list-col">
          {error ? (
            <div className="alert">
              {error} <button className="btn btn-sm" onClick={() => void loadList()}>{t('重试')}</button>
            </div>
          ) : loading ? (
            <div className="empty"><Spinner /></div>
          ) : !items.length ? (
            <div className="empty"><BellRing size={22} /> {t('暂无符合条件的事件')}</div>
          ) : (
            <div className="ib-list">
              {items.map(ev => (
                <button
                  key={ev.id}
                  className={`ib-row ev-row ${selectedId === ev.id ? 'is-selected' : ''}`}
                  aria-current={selectedId === ev.id ? 'true' : undefined}
                  onClick={() => setSelectedId(ev.id)}
                >
                  <span>
                    <strong>#{ev.id} · {ev.summary}</strong>
                    <span className="ib-meta">
                      <span className={`ev-badge ev-sev-${ev.severity}`}>{severityLabel(ev.severity)}</span>
                      <span className="ib-source">{sourceLabel(ev.source)}</span>
                      <span>{handlingLabel(ev.handling.status)}</span>
                      <time>{new Date(ev.recordedAt).toLocaleString()}</time>
                    </span>
                  </span>
                  <ChevronRight size={16} />
                </button>
              ))}
            </div>
          )}
          {cursor && (
            <button className="btn" style={{ marginTop: 10 }} onClick={() => void loadList(cursor)}>
              {t('加载更多')}
            </button>
          )}
        </div>

        <aside className="ev-detail-col">
          {!selectedId ? (
            <div className="empty">{t('选择一条事件查看详情')}</div>
          ) : !detail && !detailError ? (
            <div className="empty"><Spinner /></div>
          ) : (
            <div className="ev-card">
              <div className="ev-card-head">
                <strong>{t('事件详情')} #{selectedId}</strong>
                <button className="btn btn-ghost btn-sm" aria-label={t('关闭')} onClick={() => setSelectedId(null)}>
                  <X size={15} />
                </button>
              </div>
              {detailError && (
                <div className="alert">
                  <AlertTriangle size={14} /> {detailError}
                  <button className="btn btn-sm" onClick={() => void loadDetail(selectedId)}>{t('刷新')}</button>
                </div>
              )}
              {detail && (
                <>
                  <h3>{detail.summary}</h3>
                  <div className="ev-kv">
                    <span>{t('类型')}</span><code>{detail.type}</code>
                    <span>{t('来源')}</span><span>{sourceLabel(detail.source)}</span>
                    <span>{t('严重级')}</span><span className={`ev-badge ev-sev-${detail.severity}`}>{severityLabel(detail.severity)}</span>
                    <span>{t('首次发生')}</span><span>{new Date(detail.occurredAt).toLocaleString()}</span>
                    <span>{t('系统记录')}</span><span>{new Date(detail.recordedAt).toLocaleString()}</span>
                    <span>{t('发布序号')}</span><code>#{detail.publishSeq}</code>
                  </div>

                  <div className="ev-section">
                    <h4>{t('原始对象')}</h4>
                    {detail.source === 'monitor' && (
                      <button className="btn btn-sm" onClick={() => openMonitor(Number(detail.resourceId))}>
                        {t('查看监控项')} #{detail.resourceId}
                      </button>
                    )}
                    {detail.source === 'task' && (
                      <button className="btn btn-sm" onClick={() => openTask(Number(detail.resourceId))}>
                        {t('查看原任务')} #{detail.resourceId}
                      </button>
                    )}
                  </div>

                  <div className="ev-section">
                    <h4>{t('所有者处置')} (v{detail.handling.version})</h4>
                    <div className="ev-meta-line">
                      <span className="ib-source">{handlingLabel(detail.handling.status)}</span>
                      <span>{detail.handling.updatedByActor}</span>
                      <time>{new Date(detail.handling.updatedAt).toLocaleString()}</time>
                    </div>
                    {detail.handling.reason && <p className="ev-reason">{detail.handling.reason}</p>}
                    <textarea
                      className="input"
                      rows={2}
                      maxLength={1000}
                      placeholder={t('处置备注（退回时必填）')}
                      value={reason}
                      onChange={e => setReason(e.target.value)}
                    />
                    <div className="ev-actions">
                      <button className="btn btn-sm" disabled={busy} onClick={() => void changeHandling('acknowledged')}>
                        {t('确认事件')}
                      </button>
                      <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => void changeHandling('resolved')}>
                        <CheckCircle2 size={14} /> {t('标记已解决')}
                      </button>
                      {detail.handling.status !== 'new' && (
                        <button className="btn btn-sm" disabled={busy || !reason.trim()} onClick={() => void changeHandling('new')}>
                          {t('退回未处理')}
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="ev-section">
                    <div className="ev-card-head">
                      <h4>{t('关联任务')}</h4>
                      <button className="btn btn-sm" onClick={() => setShowConvert(v => !v)}>
                        <ListPlus size={14} /> {t('转为待办')}
                      </button>
                    </div>
                    {showConvert && (
                      <form className="ev-convert-form" onSubmit={e => void convertToTask(e)}>
                        <label>{t('任务标题')}
                          <input className="input" required maxLength={200} value={taskTitle} onChange={e => setTaskTitle(e.target.value)} />
                        </label>
                        <label>{t('任务说明')}
                          <textarea className="input" rows={2} maxLength={20000} value={taskDesc} onChange={e => setTaskDesc(e.target.value)} />
                        </label>
                        <label>{t('优先级')}
                          <select className="input" value={taskPriority} onChange={e => setTaskPriority(e.target.value as 'low' | 'normal' | 'high')}>
                            <option value="low">{t('低优先级')}</option>
                            <option value="normal">{t('普通优先级')}</option>
                            <option value="high">{t('高优先级')}</option>
                          </select>
                        </label>
                        <button className="btn btn-primary btn-sm" disabled={busy}>{t('确认创建待办')}</button>
                      </form>
                    )}
                    {detail.linkedTasks?.length ? (
                      <ul className="ev-linked-list">
                        {detail.linkedTasks.map(lt => (
                          <li key={lt.linkId}>
                            <button className="ib-result" onClick={() => openTask(lt.taskId)}>
                              #{lt.taskId} · {lt.title} ({lt.status})
                            </button>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="ev-muted">{t('尚未关联下游任务')}</p>
                    )}
                  </div>
                </>
              )}
            </div>
          )}
        </aside>
      </div>
    </div>
  )
}
