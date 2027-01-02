import { Relations } from '../components/Relations'
import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, BellRing, CheckCircle2, ChevronRight, KeyRound, ListPlus, Plus, RefreshCw, RotateCcw, Send, Trash2, Webhook, X } from 'lucide-react'
import { request } from '../lib/api'
import { t } from '../lib/i18n'
import { Spinner } from '../components/ui'
import { eventSourceLabel, eventSummary, eventTypes, taskExecutionBadge, taskState } from '../lib/workflow'
import '../styles/inbox.css'
import '../styles/events.css'

type SourceInfo = { source: string; label: string; supported: boolean }
type EventHandling = { status: 'new' | 'acknowledged' | 'resolved'; version: number; updatedByActor: string; reason: string; updatedAt: string }
type LinkedTask = { linkId: number; taskId: number; title: string; status: string; priority: string; version: number; createdByActor: string; createdAt: string }
type SourceTask = { available: false } | {
  available: true
  status: string
  queueState: string
  executionState: string
  executionStage: string | null
  recovery: 'pending' | 'recovered' | null
}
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
  sourceTask?: SourceTask
  laterEvents?: { id: number; type: string; attemptId: number; attemptNo: number }[]
}
type Page<T> = { items: T[]; nextCursor: string | null }
type WebhookSub = {
  id: number
  name: string
  url: string
  enabled: boolean
  sources: string[]
  types: string[]
  severities: string[]
  includeResourceRef: boolean
  secretFingerprint: string
  prevSecretExpiresAt: string | null
  lastDispatchedSeq: number
  createdAt: string
  updatedAt: string
}
type WebhookDelivery = {
  id: number
  subscriptionId: number
  eventId: number
  deliveryKey: string
  attemptNo: number
  maxAttempts: number
  status: 'pending' | 'in_flight' | 'succeeded' | 'failed' | 'cancelled'
  nextAttemptAt: string
  lastHttpStatus: number | null
  lastError: string
  isReplay: boolean
  updatedAt: string
}
type HostAlertRule = {
  id: number
  hostId: string
  metric: 'cpu_pct' | 'mem_pct' | 'disk_pct'
  operator: 'gte' | 'gt'
  threshold: number
  recoverThreshold: number
  consecutiveSamples: number
  severity: 'warning' | 'critical'
  enabled: boolean
}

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

const EVENT_SOURCE_ORDER = ['monitor', 'task', 'backup', 'asset', 'host'] as const

function CurrentTask({ task }: { task: SourceTask }) {
  if (!task.available) return <span className="ev-current">{t('来源不可访问')}</span>
  const badge = taskExecutionBadge(task)
  return (
    <span className="ev-current">
      {task.recovery && <b className={`ev-${task.recovery}`}>
        {task.recovery === 'recovered' ? t('历史已恢复') : t('仍待恢复')}
      </b>}
      <span>{t('原任务现状')} · {taskState(task.status)}{badge && ' · ' + badge.label}</span>
    </span>
  )
}

export default function EventsPage({
  focusId,
  urgent,
  onFocusDone,
  openTask,
  openMonitor,
}: {
  urgent?: boolean
  focusId?: number
  onFocusDone?: () => void
  openTask: (id: number) => void
  openMonitor: (id: number) => void
}) {
  const [tab, setTab] = useState<'stream' | 'webhooks' | 'host-rules'>('stream')
  const [sources, setSources] = useState<SourceInfo[]>([])
  const [items, setItems] = useState<EventItem[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  // 仅在本条历史记录中保存定位信息。浏览器返回时重新读取事实和当前任务状态。
  const saved = window.history.state?.eventView
  const [source, setSource] = useState<string>(saved?.source ?? '')
  const [type, setType] = useState<string>(saved?.type ?? '')
  const [severity, setSeverity] = useState<string>(saved?.severity ?? (urgent ? 'critical' : ''))
  const [handlingStatus, setHandlingStatus] = useState<string>(saved?.handlingStatus ?? (urgent ? 'new' : ''))
  const [recovery, setRecovery] = useState<string>(saved?.recovery ?? '')

  const [selectedId, setSelectedId] = useState<number | null>(focusId ?? saved?.selectedId ?? null)
  useEffect(() => {
    const eventView = { selectedId, source, type, severity, handlingStatus, recovery }
    window.history.replaceState({ ...window.history.state, eventView }, '')
  }, [selectedId, source, type, severity, handlingStatus, recovery])
  const [detail, setDetail] = useState<EventItem | null>(null)
  const [detailError, setDetailError] = useState('')
  const [busy, setBusy] = useState(false)
  const [reason, setReason] = useState('')
  const [showConvert, setShowConvert] = useState(false)
  const [taskTitle, setTaskTitle] = useState('')
  const [taskDesc, setTaskDesc] = useState('')
  const [taskPriority, setTaskPriority] = useState<'low' | 'normal' | 'high'>('normal')

  // Webhook panel state
  const [webhooks, setWebhooks] = useState<WebhookSub[]>([])
  const [deliveries, setDeliveries] = useState<WebhookDelivery[]>([])
  const [whName, setWhName] = useState('')
  const [whUrl, setWhUrl] = useState('')
  const [whRef, setWhRef] = useState(false)
  const [whMsg, setWhMsg] = useState('')
  const [whError, setWhError] = useState('')
  const [revealedSecret, setRevealedSecret] = useState<{ name: string; secret: string } | null>(null)
  const [previewData, setPreviewData] = useState<Record<string, unknown> | null>(null)

  // Host alert rules state
  const [rules, setRules] = useState<HostAlertRule[]>([])
  const [ruleHost, setRuleHost] = useState('*')
  const [ruleMetric, setRuleMetric] = useState<'cpu_pct' | 'mem_pct' | 'disk_pct'>('cpu_pct')
  const [ruleOp, setRuleOp] = useState<'gte' | 'gt'>('gte')
  const [ruleThreshold, setRuleThreshold] = useState(90)
  const [ruleRecover, setRuleRecover] = useState(80)
  const [ruleSamples, setRuleSamples] = useState(1)
  const [ruleSev, setRuleSev] = useState<'warning' | 'critical'>('warning')
  const [ruleError, setRuleError] = useState('')

  const aliveRef = useRef(true)
  const detailRef = useRef<HTMLElement>(null)
  const detailSerial = useRef(0)
  useEffect(() => {
    if (detail && detail.id === selectedId) detailRef.current?.focus()
  }, [detail?.id, selectedId])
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
    if (!next) { setLoading(true); setCursor(null); setError('') }
    const params = new URLSearchParams()
    if (source) params.set('source', source)
    if (type) params.set('type', type)
    if (severity) params.set('severity', severity)
    if (handlingStatus) params.set('handlingStatus', handlingStatus)
    if (recovery) params.set('recovery', recovery)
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
  }, [source, type, severity, handlingStatus, recovery])

  const loadDetail = useCallback(async (id: number, keepDraft = false) => {
    const n = ++detailSerial.current
    setDetailError('')
    try {
      const res = await request<EventItem>('/events/' + id)
      if (!aliveRef.current || n !== detailSerial.current) return
      setDetail(res)
      if (keepDraft) return
      setTaskTitle(eventSummary(res).slice(0, 200))
      setTaskDesc(`${t('来源事件')} #${res.id} (${res.type}): ${res.summary}`)
    } catch {
      if (aliveRef.current && n === detailSerial.current) setDetailError(t('事件详情加载失败'))
    }
  }, [])

  const loadWebhooks = useCallback(async () => {
    setWhError('')
    try {
      const [subs, dels] = await Promise.all([
        request<{ items: WebhookSub[] }>('/events/webhooks'),
        request<Page<WebhookDelivery>>('/events/webhook-deliveries?limit=20'),
      ])
      if (!aliveRef.current) return
      setWebhooks(subs.items)
      setDeliveries(dels.items)
    } catch {
      if (aliveRef.current) setWhError(t('Webhook 列表加载失败'))
    }
  }, [])

  const loadRules = useCallback(async () => {
    setRuleError('')
    try {
      const res = await request<{ items: HostAlertRule[] }>('/events/host-alert-rules')
      if (aliveRef.current) setRules(res.items)
    } catch {
      if (aliveRef.current) setRuleError(t('主机告警规则加载失败'))
    }
  }, [])

  useEffect(() => { void loadSources() }, [loadSources])
  useEffect(() => { void loadList() }, [loadList])
  useEffect(() => {
    if (tab === 'webhooks') void loadWebhooks()
    else if (tab === 'host-rules') void loadRules()
  }, [tab, loadWebhooks, loadRules])
  useEffect(() => {
    ++detailSerial.current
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
      setDetail(old => old?.id === detail.id ? { ...old, handling: updated } : old)
      if (handlingStatus || recovery) void loadList()
      else setItems(old => old.map(it => it.id === detail.id ? { ...it, handling: updated } : it))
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
    if (!detail || busy) return
    const serial = detailSerial.current
    setBusy(true)
    setDetailError('')
    try {
      await request('/events/' + detail.id + '/convert-to-task', {
        method: 'POST',
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({ title: taskTitle, description: taskDesc, priority: taskPriority }),
      })
      if (!aliveRef.current || serial !== detailSerial.current) return
      setShowConvert(false)
      await loadDetail(detail.id)
    } catch {
      if (aliveRef.current && serial === detailSerial.current) setDetailError(t('转为待办失败，请重试'))
    } finally {
      if (aliveRef.current) setBusy(false)
    }
  }

  async function createWebhook(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true); setWhError(''); setWhMsg('')
    try {
      const res = await request<{ subscription: WebhookSub; secret: string }>('/events/webhooks', {
        method: 'POST',
        body: JSON.stringify({ name: whName, url: whUrl, enabled: false, includeResourceRef: whRef }),
      })
      if (!aliveRef.current) return
      setRevealedSecret({ name: res.subscription.name, secret: res.secret })
      setWhName(''); setWhUrl(''); setWhRef(false)
      await loadWebhooks()
    } catch {
      if (aliveRef.current) setWhError(t('创建 Webhook 失败（须为合法 https:// 公网端点）'))
    } finally {
      if (aliveRef.current) setBusy(false)
    }
  }

  async function toggleWebhook(sub: WebhookSub) {
    setBusy(true); setWhError(''); setWhMsg('')
    try {
      await request('/events/webhooks/' + sub.id, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: !sub.enabled }),
      })
      if (!aliveRef.current) return
      if (sub.enabled) setWhMsg(t('已禁用订阅：待发送记录已取消，在途请求无法撤回'))
      await loadWebhooks()
    } catch {
      if (aliveRef.current) setWhError(t('更新 Webhook 状态失败'))
    } finally {
      if (aliveRef.current) setBusy(false)
    }
  }

  async function deleteWebhook(id: number) {
    setBusy(true); setWhError('')
    try {
      await request('/events/webhooks/' + id, { method: 'DELETE' })
      if (aliveRef.current) await loadWebhooks()
    } catch {
      if (aliveRef.current) setWhError(t('删除 Webhook 失败'))
    } finally {
      if (aliveRef.current) setBusy(false)
    }
  }

  async function rotateSecret(sub: WebhookSub) {
    setBusy(true); setWhError(''); setWhMsg('')
    try {
      const res = await request<{ secret: string; prevSecretExpiresAt: string }>('/events/webhooks/' + sub.id + '/rotate-secret', {
        method: 'POST',
        body: JSON.stringify({}),
      })
      if (!aliveRef.current) return
      setRevealedSecret({ name: sub.name, secret: res.secret })
      setWhMsg(t('密钥已轮换，旧密钥保留双签名兼容期至 ') + new Date(res.prevSecretExpiresAt).toLocaleString())
      await loadWebhooks()
    } catch {
      if (aliveRef.current) setWhError(t('轮换密钥失败'))
    } finally {
      if (aliveRef.current) setBusy(false)
    }
  }

  async function previewWebhook(id: number) {
    setWhError('')
    try {
      const res = await request<Record<string, unknown>>('/events/webhooks/' + id + '/preview', { method: 'POST', body: '{}' })
      if (aliveRef.current) setPreviewData(res)
    } catch {
      if (aliveRef.current) setWhError(t('预览载荷失败'))
    }
  }

  async function testWebhook(id: number) {
    setBusy(true); setWhError(''); setWhMsg('')
    try {
      const res = await request<{ ok: boolean; statusCode: number | null; durationMs: number; error?: string }>('/events/webhooks/' + id + '/test', {
        method: 'POST', body: '{}',
      })
      if (!aliveRef.current) return
      setWhMsg(res.ok ? t('测试投递成功') + ` (HTTP ${res.statusCode}, ${res.durationMs}ms)` : `${t('测试投递失败')}: ${res.error || res.statusCode}`)
    } catch {
      if (aliveRef.current) setWhError(t('测试投递失败'))
    } finally {
      if (aliveRef.current) setBusy(false)
    }
  }

  async function replayDelivery(id: number) {
    setBusy(true); setWhError(''); setWhMsg('')
    try {
      await request('/events/webhook-deliveries/' + id + '/replay', { method: 'POST', body: '{}' })
      if (!aliveRef.current) return
      setWhMsg(t('已加入重投队列'))
      await loadWebhooks()
    } catch (e) {
      if (!aliveRef.current) return
      const st = (e as { status?: number }).status
      setWhError(st === 409 ? t('订阅已禁用，无法重投') : t('手动重投失败'))
    } finally {
      if (aliveRef.current) setBusy(false)
    }
  }

  async function createRule(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true); setRuleError('')
    try {
      await request('/events/host-alert-rules', {
        method: 'POST',
        body: JSON.stringify({
          hostId: ruleHost,
          metric: ruleMetric,
          operator: ruleOp,
          threshold: Number(ruleThreshold),
          recoverThreshold: Number(ruleRecover),
          consecutiveSamples: Number(ruleSamples),
          severity: ruleSev,
          enabled: true,
        }),
      })
      if (aliveRef.current) await loadRules()
    } catch {
      if (aliveRef.current) setRuleError(t('创建规则失败（恢复阈值须不高于告警阈值）'))
    } finally {
      if (aliveRef.current) setBusy(false)
    }
  }

  async function toggleRule(rule: HostAlertRule) {
    setBusy(true); setRuleError('')
    try {
      await request('/events/host-alert-rules/' + rule.id, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: !rule.enabled }),
      })
      if (aliveRef.current) await loadRules()
    } catch {
      if (aliveRef.current) setRuleError(t('更新规则失败'))
    } finally {
      if (aliveRef.current) setBusy(false)
    }
  }

  async function deleteRule(id: number) {
    setBusy(true); setRuleError('')
    try {
      await request('/events/host-alert-rules/' + id, { method: 'DELETE' })
      if (aliveRef.current) await loadRules()
    } catch {
      if (aliveRef.current) setRuleError(t('删除规则失败'))
    } finally {
      if (aliveRef.current) setBusy(false)
    }
  }

  return (
    <div className="page page-wide ib-page events-page">
      <div className="ev-sources" aria-label={t('事件来源状态')}>
        {sources.map(s => (
          <span key={s.source} className={`ev-source-pill ${s.supported ? 'is-on' : 'is-off'}`}>
            {eventSourceLabel(s.source)} · {s.supported ? t('已启用') : t('未支持')}
          </span>
        ))}
      </div>

      <div className="ev-filters" role="tablist" aria-label={t('事件中心视图')}>
        <button role="tab" aria-selected={tab === 'stream'} className={`btn btn-sm ${tab === 'stream' ? 'btn-primary' : ''}`} onClick={() => setTab('stream')}>
          <BellRing size={14} /> {t('事件流')}
        </button>
        <button role="tab" aria-selected={tab === 'webhooks'} className={`btn btn-sm ${tab === 'webhooks' ? 'btn-primary' : ''}`} onClick={() => setTab('webhooks')}>
          <Webhook size={14} /> {t('Webhook 投递')}
        </button>
        <button role="tab" aria-selected={tab === 'host-rules'} className={`btn btn-sm ${tab === 'host-rules' ? 'btn-primary' : ''}`} onClick={() => setTab('host-rules')}>
          <AlertTriangle size={14} /> {t('主机告警规则')}
        </button>
      </div>

      {tab === 'webhooks' && (
        <div className="ev-section">
          {whError && <div className="alert"><AlertTriangle size={14} /> {whError}</div>}
          {whMsg && <div className="ev-reason">{whMsg}</div>}
          {revealedSecret && (
            <div className="ev-card" style={{ marginBottom: 12 }}>
              <div className="ev-card-head">
                <strong><KeyRound size={14} /> {t('一次性签名密钥')} ({revealedSecret.name})</strong>
                <button className="btn btn-ghost btn-sm" onClick={() => setRevealedSecret(null)}><X size={14} /></button>
              </div>
              <p className="ev-muted">{t('此明文密钥仅显示一次，请立即保存：')}</p>
              <code style={{ wordBreak: 'break-all' }}>{revealedSecret.secret}</code>
            </div>
          )}
          <form className="ev-filters" onSubmit={e => void createWebhook(e)}>
            <input className="input" required maxLength={80} placeholder={t('订阅名称')} value={whName} onChange={e => setWhName(e.target.value)} />
            <input className="input" required type="url" placeholder="https://example.com/webhook" value={whUrl} onChange={e => setWhUrl(e.target.value)} style={{ minWidth: 240 }} />
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
              <input type="checkbox" checked={whRef} onChange={e => setWhRef(e.target.checked)} /> {t('包含 resourceRef')}
            </label>
            <button className="btn btn-primary btn-sm" disabled={busy}><Plus size={14} /> {t('新建 Webhook（默认关闭）')}</button>
            <button type="button" className="btn btn-sm" onClick={() => void loadWebhooks()}><RefreshCw size={14} /> {t('刷新')}</button>
          </form>
          {!webhooks.length ? (
            <div className="empty">{t('尚未配置 event.v1 Webhook 订阅')}</div>
          ) : (
            <div className="ib-list" style={{ marginBottom: 16 }}>
              {webhooks.map(sub => (
                <div key={sub.id} className="ev-card" style={{ marginBottom: 8 }}>
                  <div className="ev-card-head">
                    <strong>{sub.name} <span className={`ev-source-pill ${sub.enabled ? 'is-on' : 'is-off'}`}>{sub.enabled ? t('已启用') : t('已禁用')}</span></strong>
                    <div className="ev-actions">
                      <button className="btn btn-sm" disabled={busy} onClick={() => void toggleWebhook(sub)}>{sub.enabled ? t('禁用') : t('启用')}</button>
                      <button className="btn btn-sm" disabled={busy} onClick={() => void previewWebhook(sub.id)}>{t('预览载荷')}</button>
                      <button className="btn btn-sm" disabled={busy} onClick={() => void testWebhook(sub.id)}><Send size={13} /> {t('测试发送')}</button>
                      <button className="btn btn-sm" disabled={busy} onClick={() => void rotateSecret(sub)}><KeyRound size={13} /> {t('轮换密钥')}</button>
                      <button className="btn btn-sm" disabled={busy} onClick={() => void deleteWebhook(sub.id)}><Trash2 size={13} /></button>
                    </div>
                  </div>
                  <div className="ev-meta-line">
                    <code>{sub.url}</code>
                    <span>{sub.secretFingerprint}</span>
                    <span>{sub.includeResourceRef ? t('含 resourceRef') : t('最小载荷')}</span>
                    {sub.prevSecretExpiresAt && <span>{t('双签兼容至')} {new Date(sub.prevSecretExpiresAt).toLocaleString()}</span>}
                  </div>
                </div>
              ))}
            </div>
          )}
          {previewData && (
            <div className="ev-card" style={{ marginBottom: 16 }}>
              <div className="ev-card-head">
                <strong>{t('event.v1 载荷预览')}</strong>
                <button className="btn btn-ghost btn-sm" onClick={() => setPreviewData(null)}><X size={14} /></button>
              </div>
              <pre style={{ overflow: 'auto', fontSize: 12 }}>{JSON.stringify(previewData, null, 2)}</pre>
            </div>
          )}
          <h4>{t('投递日志')}</h4>
          {!deliveries.length ? (
            <div className="empty">{t('暂无投递记录')}</div>
          ) : (
            <div className="ib-list">
              {deliveries.map(d => (
                <div key={d.id} className="ev-card" style={{ marginBottom: 6 }}>
                  <div className="ev-card-head">
                    <span>
                      <strong>#{d.id}</strong> · event #{d.eventId} · <span className="ib-source">{d.status}</span>
                      {d.isReplay && <span className="ib-source" style={{ marginLeft: 6 }}>{t('重投')}</span>}
                      {d.status === 'in_flight' && <span className="ev-muted" style={{ marginLeft: 6 }}>({t('在途不可撤回')})</span>}
                    </span>
                    <button className="btn btn-sm" disabled={busy} onClick={() => void replayDelivery(d.id)}>
                      <RotateCcw size={13} /> {t('手动重投')}
                    </button>
                  </div>
                  <div className="ev-meta-line">
                    <span>{t('尝试')} {d.attemptNo}/{d.maxAttempts}</span>
                    {d.lastHttpStatus !== null && <span>HTTP {d.lastHttpStatus}</span>}
                    {d.lastError && <span>{d.lastError}</span>}
                    <time>{new Date(d.updatedAt).toLocaleString()}</time>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {tab === 'host-rules' && (
        <div className="ev-section">
          {ruleError && <div className="alert"><AlertTriangle size={14} /> {ruleError}</div>}
          <form className="ev-filters" onSubmit={e => void createRule(e)}>
            <input className="input" required maxLength={120} placeholder={t('主机 ID 或 *')} value={ruleHost} onChange={e => setRuleHost(e.target.value)} />
            <select className="input" value={ruleMetric} onChange={e => setRuleMetric(e.target.value as 'cpu_pct' | 'mem_pct' | 'disk_pct')}>
              <option value="cpu_pct">cpu_pct</option>
              <option value="mem_pct">mem_pct</option>
              <option value="disk_pct">disk_pct</option>
            </select>
            <select className="input" value={ruleOp} onChange={e => setRuleOp(e.target.value as 'gte' | 'gt')}>
              <option value="gte">&gt;=</option>
              <option value="gt">&gt;</option>
            </select>
            <input className="input" type="number" min={0} max={100} style={{ width: 84 }} value={ruleThreshold} onChange={e => setRuleThreshold(Number(e.target.value))} title={t('告警阈值 %')} />
            <input className="input" type="number" min={0} max={100} style={{ width: 84 }} value={ruleRecover} onChange={e => setRuleRecover(Number(e.target.value))} title={t('恢复阈值 %')} />
            <input className="input" type="number" min={1} max={100} style={{ width: 72 }} value={ruleSamples} onChange={e => setRuleSamples(Number(e.target.value))} title={t('连续采样次数')} />
            <select className="input" value={ruleSev} onChange={e => setRuleSev(e.target.value as 'warning' | 'critical')}>
              <option value="warning">{t('警告')}</option>
              <option value="critical">{t('严重')}</option>
            </select>
            <button className="btn btn-primary btn-sm" disabled={busy}><Plus size={14} /> {t('添加规则')}</button>
          </form>
          {!rules.length ? (
            <div className="empty">{t('未配置规则不会自动猜测告警')}</div>
          ) : (
            <div className="ib-list">
              {rules.map(r => (
                <div key={r.id} className="ev-card" style={{ marginBottom: 8 }}>
                  <div className="ev-card-head">
                    <span>
                      <strong>{r.hostId}</strong> · <code>{r.metric} {r.operator === 'gt' ? '>' : '>='} {r.threshold}%</code> ({t('恢复阈值')} &lt;= {r.recoverThreshold}%, {r.consecutiveSamples}x)
                    </span>
                    <div className="ev-actions">
                      <button className="btn btn-sm" disabled={busy} onClick={() => void toggleRule(r)}>{r.enabled ? t('禁用') : t('启用')}</button>
                      <button className="btn btn-sm" disabled={busy} onClick={() => void deleteRule(r.id)}><Trash2 size={13} /></button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {tab === 'stream' && (() => {
        const types = eventTypes()
        const groupedTypes = EVENT_SOURCE_ORDER.map(src => ({
          source: src,
          entries: Object.entries(types).filter(([key]) => key.startsWith(src + '.')),
        })).filter(group => group.entries.length > 0)
        return (
        <>
      <div className="ev-filters" onChange={() => setSelectedId(null)}>
        <select className="input" aria-label={t('来源')} value={source} onChange={e => setSource(e.target.value)}>
          <option value="">{t('全部来源')}</option>
          {EVENT_SOURCE_ORDER.map(src => (
            <option key={src} value={src}>{eventSourceLabel(src)}</option>
          ))}
        </select>
        <select className="input" aria-label={t('类型')} value={type} onChange={e => setType(e.target.value)}>
          <option value="">{t('全部类型')}</option>
          {groupedTypes.map(group => (
            <optgroup key={group.source} label={eventSourceLabel(group.source)}>
              {group.entries.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </optgroup>
          ))}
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
        <select className="input" aria-label={t('任务恢复状态')} value={recovery} onChange={e => setRecovery(e.target.value)}>
          <option value="">{t('全部恢复状态')}</option>
          <option value="pending">{t('仍需处理')}</option>
          <option value="recovered_unconfirmed">{t('历史已恢复但人工未确认')}</option>
        </select>
        <button className="btn btn-sm" disabled={busy} onClick={() => {
          void loadList()
          if (selectedId) void loadDetail(selectedId, showConvert)
        }}>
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
                    <strong>#{ev.id} · {eventSummary(ev)}</strong>
                    <span className="ib-meta">
                      <span className={`ev-badge ev-sev-${ev.severity}`}>{severityLabel(ev.severity)}</span>
                      <span className="ib-source">{eventSourceLabel(ev.source)}</span>
                      <span className="ev-badge ev-type">{types[ev.type] ?? ev.type}</span>
                      <span>{ev.sourceTask && t('人工处置') + ' · '}{handlingLabel(ev.handling.status)}</span>
                      <time>{new Date(ev.recordedAt).toLocaleString()}</time>
                    </span>
                    {ev.sourceTask && <CurrentTask task={ev.sourceTask} />}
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

        <aside ref={detailRef} tabIndex={-1} className="ev-detail-col">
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
                  <h3>{eventSummary(detail)}</h3>
                  {detail.sourceTask && <CurrentTask task={detail.sourceTask} />}
                  <Relations kind="event" id={detail.id} />
                  <details><summary>{t('审计字段')}</summary><code>{detail.type} · {detail.summary}</code></details>
                  <div className="ev-kv">
                    <span>{t('类型')}</span><span>{types[detail.type] ?? detail.type}</span>
                    <span>{t('来源')}</span><span>{eventSourceLabel(detail.source)}</span>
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
                    {detail.sourceTask?.available && (
                      <button className="btn btn-sm" onClick={() => openTask(Number(detail.resourceId))}>
                        {t('查看原任务')} #{detail.resourceId}
                      </button>
                    )}
                    {!!detail.laterEvents?.length && (
                      <div className="ev-later">
                        <h4>{t('后续队列事件')}</h4>
                        {detail.laterEvents.map(event => (
                          <button key={event.id} className="ib-result" disabled={busy} onClick={() => setSelectedId(event.id)}>
                            #{event.id} · {t('尝试')} #{event.attemptNo} · {types[event.type]}
                          </button>
                        ))}
                      </div>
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
                      <button className="btn btn-sm" disabled={busy} onClick={() => setShowConvert(v => !v)}>
                        <ListPlus size={14} /> {t('转为待办')}
                      </button>
                    </div>
                    {showConvert && (
                      <form className="ev-convert-form" onSubmit={e => void convertToTask(e)}>
                        {detail.sourceTask?.available && detail.sourceTask.status === 'done' && (
                          <p className="ev-notice">{t('原任务已完成，请确认是否仍需跟进。')}</p>
                        )}
                        {!!detail.linkedTasks?.length && (
                          <p className="ev-notice">{t('已有关联任务。重复转换会复用已有的人工待办。')}</p>
                        )}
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
                        <button className="btn btn-primary btn-sm" disabled={busy}>
                          {detail.linkedTasks?.some(task => task.createdByActor === 'owner') ? t('确认复用待办') : t('确认创建待办')}
                        </button>
                      </form>
                    )}
                    {detail.linkedTasks?.length ? (
                      <ul className="ev-linked-list">
                        {detail.linkedTasks.map(lt => (
                          <li key={lt.linkId}>
                            <button className="ib-result" onClick={() => openTask(lt.taskId)}>
                              #{lt.taskId} · {lt.title} ({taskState(lt.status)})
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
        </>
        )
      })()}
    </div>
  )
}
