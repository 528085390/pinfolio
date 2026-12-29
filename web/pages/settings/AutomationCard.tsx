import { Workflow } from 'lucide-react'
import { useEffect, useState, type FormEvent } from 'react'
import {
  handling, incidents, priorities, severities, statuses, triggers,
  type ActionSpec, type AutomationOptions, type Preview, type ReplayPreview,
  type ReplayResult, type RuleListItem, type Run, type RunPage, type RunStatus, type Spec,
} from '../../../shared/automation'
import { request } from '../../lib/api/http'
import { t } from '../../lib/i18n'

const base = '/automation-rules'

const triggerLabel = (type: typeof triggers[number]) => ({
  'monitor.incident.opened': t('监控故障打开'),
  'monitor.incident.closed': t('监控故障关闭'),
  'task.overdue': t('任务逾期'),
  'backup.failed': t('备份失败'),
  'asset.expiring': t('资产即将到期'),
  'asset.expired': t('资产已到期'),
  'host.metric.alert.opened': t('主机告警触发'),
  'host.metric.alert.closed': t('主机告警解除'),
})[type]

const statusLabel = (s: string) => ({
  skipped: t('已跳过'),
  pending: t('等待执行'),
  running: t('执行中'),
  retrying: t('等待重试'),
  failed: t('执行失败'),
  succeeded: t('执行成功'),
  cancelled: t('已取消'),
} as Record<string, string>)[s] ?? s

const handlingText = (s: typeof handling[number]) => ({
  new: t('未处理'),
  acknowledged: t('已确认'),
  resolved: t('已解决'),
})[s]

const severityText = (s: typeof severities[number]) => ({
  info: t('信息'),
  warning: t('警告'),
  critical: t('严重'),
})[s]

const priorityText = (s: typeof priorities[number]) => ({
  low: t('低'),
  normal: t('普通'),
  high: t('高'),
})[s]

const incidentText = (s: typeof incidents[number]) => ({
  down: t('不可用'),
  missing: t('断报'),
  recovered: t('故障已恢复'),
  reported: t('已上报'),
})[s]

const actionLabel = (id: string) => ({
  task: t('创建或关联任务'),
  suggest: t('事件标记建议'),
  notify: t('通知渠道'),
} as Record<string, string>)[id] ?? id

const reasonText = (r: string) => ({
  type: t('事件类型不匹配'),
  loop: t('自动链路防循环'),
  unavailable: t('关联资源不可用'),
  resourceId: t('资源不匹配'),
  status: t('处置状态不匹配'),
  severity: t('严重级不匹配'),
  priority: t('优先级不匹配'),
  incident: t('故障类型不匹配'),
  tag: t('标签不匹配'),
  window: t('不在时间窗内'),
  notification_event: t('非有效监控故障事件'),
  rate_limited: t('触发每规则限流'),
} as Record<string, string>)[r] ?? r

type DraftState = {
  id: number
  version: number
  name: string
  type: typeof triggers[number]
  resourceId: string
  tag: string
  status: '' | typeof handling[number]
  severity: '' | typeof severities[number]
  priority: '' | typeof priorities[number]
  incident: '' | typeof incidents[number]
  from: string
  to: string
  useTask: boolean
  taskTitle: string
  taskPriority: typeof priorities[number]
  useSuggest: boolean
  suggestStatus: 'acknowledged' | 'resolved'
  useNotify: boolean
  channelId: string
}

function makeDraft(rule?: RuleListItem): DraftState {
  const task = rule?.actionSpecs.find(a => a.id === 'task')
  const suggest = rule?.actionSpecs.find(a => a.id === 'suggest')
  const notify = rule?.actionSpecs.find(a => a.id === 'notify')
  return {
    id: rule?.id ?? 0,
    version: rule?.version ?? 0,
    name: rule?.name ?? '',
    type: rule?.triggerSpec.type ?? 'monitor.incident.opened',
    resourceId: rule?.conditionSpec.resourceId ?? '',
    tag: rule?.conditionSpec.tag ?? '',
    status: rule?.conditionSpec.status ?? '',
    severity: rule?.conditionSpec.severity ?? '',
    priority: rule?.conditionSpec.priority ?? '',
    incident: rule?.conditionSpec.incident ?? '',
    from: rule?.conditionSpec.from ?? '',
    to: rule?.conditionSpec.to ?? '',
    useTask: rule ? Boolean(task) : true,
    taskTitle: task?.title ?? '{summary}',
    taskPriority: task?.priority ?? 'high',
    useSuggest: Boolean(suggest),
    suggestStatus: suggest?.status ?? 'acknowledged',
    useNotify: Boolean(notify),
    channelId: notify ? String(notify.channelId) : '',
  }
}

function RuleEditor({
  initial,
  options,
  busy,
  onSave,
  onCancel,
}: {
  initial: DraftState
  options: AutomationOptions | null
  busy: boolean
  onSave: (spec: Spec, id: number, version: number) => void
  onCancel: () => void
}) {
  const [d, setD] = useState<DraftState>(initial)
  const source = d.type.split('.')[0]
  const canTag = source === 'monitor' || source === 'asset'
  const canPriority = source === 'task'
  const canIncident = source === 'monitor'
  const canNotify = source === 'monitor'
  const enabledChannels = (options?.channels ?? []).filter(c => c.enabled)

  function setTrigger(type: typeof triggers[number]) {
    const nextSource = type.split('.')[0]
    setD(prev => ({
      ...prev,
      type,
      resourceId: nextSource === prev.type.split('.')[0] ? prev.resourceId : '',
      tag: nextSource === 'monitor' || nextSource === 'asset' ? prev.tag : '',
      priority: nextSource === 'task' ? prev.priority : '',
      incident: nextSource === 'monitor' ? prev.incident : '',
      useNotify: nextSource === 'monitor' ? prev.useNotify : false,
    }))
  }

  function submit(e: FormEvent) {
    e.preventDefault()
    const conditionSpec: Spec['conditionSpec'] = {}
    if (d.resourceId.trim()) conditionSpec.resourceId = d.resourceId.trim()
    if (canTag && d.tag.trim()) conditionSpec.tag = d.tag.trim()
    if (d.status) conditionSpec.status = d.status
    if (d.severity) conditionSpec.severity = d.severity
    if (canPriority && d.priority) conditionSpec.priority = d.priority
    if (canIncident && d.incident) conditionSpec.incident = d.incident
    if (d.from.trim() || d.to.trim()) {
      conditionSpec.from = d.from.trim()
      conditionSpec.to = d.to.trim()
    }
    const actionSpecs: ActionSpec[] = []
    if (d.useTask) actionSpecs.push({ id: 'task', title: d.taskTitle.trim(), priority: d.taskPriority })
    if (d.useSuggest) actionSpecs.push({ id: 'suggest', status: d.suggestStatus })
    if (canNotify && d.useNotify && d.channelId) {
      actionSpecs.push({ id: 'notify', channelId: Number(d.channelId) })
    }
    onSave({ name: d.name.trim(), triggerSpec: { type: d.type }, conditionSpec, actionSpecs }, d.id, d.version)
  }

  const knownResources = source === 'monitor'
    ? (options?.monitors ?? []).map(m => ({ id: String(m.id), label: `#${m.id} · ${m.name}${m.group ? ' [' + m.group + ']' : ''}` }))
    : source === 'asset'
      ? (options?.assets ?? []).map(a => ({ id: String(a.id), label: `#${a.id} · ${a.name}` }))
      : []

  return (
    <form className="set-zone set-stack auto-editor" onSubmit={submit}>
      <div className="set-card-head">
        <strong>{d.id ? t('编辑规则') + ` #${d.id} (v${d.version})` : t('新建自动化规则（默认禁用草稿）')}</strong>
      </div>
      <label className="field">
        <span className="field-label">{t('规则名称')}</span>
        <input
          className="input"
          required
          maxLength={100}
          placeholder={t('例如：故障打开自动建排查单')}
          value={d.name}
          onChange={e => setD(prev => ({ ...prev, name: e.target.value }))}
        />
      </label>

      <div className="auto-clause">
        <div className="auto-clause-title">{t('当……发生')}</div>
        <label className="field">
          <span className="field-label">{t('触发事件')}</span>
          <select className="input" value={d.type} onChange={e => setTrigger(e.target.value as typeof triggers[number])}>
            {triggers.map(tr => <option key={tr} value={tr}>{triggerLabel(tr)} ({tr})</option>)}
          </select>
        </label>
      </div>

      <div className="auto-clause">
        <div className="auto-clause-title">{t('且……满足（留空表示不限，多条件为 AND）')}</div>
        <div className="notify-grid">
          <label className="field">
            <span className="field-label">{t('指定资源 ID')}</span>
            {knownResources.length > 0 ? (
              <select className="input" value={d.resourceId} onChange={e => setD(prev => ({ ...prev, resourceId: e.target.value }))}>
                <option value="">{t('不限资源')}</option>
                {knownResources.map(r => <option key={r.id} value={r.id}>{r.label}</option>)}
              </select>
            ) : (
              <input
                className="input"
                maxLength={128}
                placeholder={t('可选，按源对象 ID 或 key')}
                value={d.resourceId}
                onChange={e => setD(prev => ({ ...prev, resourceId: e.target.value }))}
              />
            )}
          </label>
          <label className="field">
            <span className="field-label">{t('标签/分组')}{!canTag ? ' · ' + t('当前来源不支持') : ''}</span>
            <input
              className="input"
              maxLength={80}
              disabled={!canTag}
              placeholder={canTag ? t('可选，例如 prod') : t('不可选')}
              value={d.tag}
              onChange={e => setD(prev => ({ ...prev, tag: e.target.value }))}
            />
          </label>
          <label className="field">
            <span className="field-label">{t('处置状态')}</span>
            <select className="input" value={d.status} onChange={e => setD(prev => ({ ...prev, status: e.target.value as DraftState['status'] }))}>
              <option value="">{t('不限状态')}</option>
              {handling.map(h => <option key={h} value={h}>{handlingText(h)}</option>)}
            </select>
          </label>
          <label className="field">
            <span className="field-label">{t('严重级')}</span>
            <select className="input" value={d.severity} onChange={e => setD(prev => ({ ...prev, severity: e.target.value as DraftState['severity'] }))}>
              <option value="">{t('不限级别')}</option>
              {severities.map(s => <option key={s} value={s}>{severityText(s)}</option>)}
            </select>
          </label>
          <label className="field">
            <span className="field-label">{t('任务优先级')}{!canPriority ? ' · ' + t('当前来源不支持') : ''}</span>
            <select
              className="input"
              disabled={!canPriority}
              value={d.priority}
              onChange={e => setD(prev => ({ ...prev, priority: e.target.value as DraftState['priority'] }))}
            >
              <option value="">{canPriority ? t('不限优先级') : t('不可选')}</option>
              {priorities.map(p => <option key={p} value={p}>{priorityText(p)}</option>)}
            </select>
          </label>
          <label className="field">
            <span className="field-label">{t('故障类型')}{!canIncident ? ' · ' + t('当前来源不支持') : ''}</span>
            <select
              className="input"
              disabled={!canIncident}
              value={d.incident}
              onChange={e => setD(prev => ({ ...prev, incident: e.target.value as DraftState['incident'] }))}
            >
              <option value="">{canIncident ? t('不限故障类型') : t('不可选')}</option>
              {incidents.map(i => <option key={i} value={i}>{incidentText(i)}</option>)}
            </select>
          </label>
          <label className="field">
            <span className="field-label">{t('时间窗起（HH:mm）')}</span>
            <input
              className="input"
              placeholder="23:00"
              pattern="(?:[01]\d|2[0-3]):[0-5]\d"
              value={d.from}
              onChange={e => setD(prev => ({ ...prev, from: e.target.value }))}
            />
          </label>
          <label className="field">
            <span className="field-label">{t('时间窗止（HH:mm）')}</span>
            <input
              className="input"
              placeholder="06:00"
              pattern="(?:[01]\d|2[0-3]):[0-5]\d"
              value={d.to}
              onChange={e => setD(prev => ({ ...prev, to: e.target.value }))}
            />
          </label>
        </div>
        {options?.timeZone && <span className="sec-hint">{t('时间窗按实例时区计算：')} {options.timeZone}</span>}
      </div>

      <div className="auto-clause set-stack">
        <div className="auto-clause-title">{t('就……执行（仅限安全白名单动作）')}</div>
        <label className="auto-check">
          <input type="checkbox" checked={d.useTask} onChange={e => setD(prev => ({ ...prev, useTask: e.target.checked }))} />
          <span>{t('创建或关联任务（复用人工转待办去重键）')}</span>
        </label>
        {d.useTask && (
          <div className="notify-grid">
            <label className="field">
              <span className="field-label">{t('任务标题模板')}</span>
              <input
                className="input"
                required
                maxLength={200}
                value={d.taskTitle}
                onChange={e => setD(prev => ({ ...prev, taskTitle: e.target.value }))}
              />
            </label>
            <label className="field">
              <span className="field-label">{t('任务优先级')}</span>
              <select
                className="input"
                value={d.taskPriority}
                onChange={e => setD(prev => ({ ...prev, taskPriority: e.target.value as typeof priorities[number] }))}
              >
                {priorities.map(p => <option key={p} value={p}>{priorityText(p)}</option>)}
              </select>
            </label>
          </div>
        )}
        {d.useTask && <span className="sec-hint">{t('可用占位符：')} {'{type} {resourceId} {summary} {eventId}'}</span>}

        <label className="auto-check">
          <input type="checkbox" checked={d.useSuggest} onChange={e => setD(prev => ({ ...prev, useSuggest: e.target.checked }))} />
          <span>{t('记录事件标记建议（不替代所有者处置）')}</span>
        </label>
        {d.useSuggest && (
          <select
            className="input"
            value={d.suggestStatus}
            onChange={e => setD(prev => ({ ...prev, suggestStatus: e.target.value as 'acknowledged' | 'resolved' }))}
          >
            <option value="acknowledged">{t('建议确认')}</option>
            <option value="resolved">{t('建议解决')}</option>
          </select>
        )}

        <label className="auto-check">
          <input
            type="checkbox"
            disabled={!canNotify || !enabledChannels.length}
            checked={canNotify && d.useNotify}
            onChange={e => setD(prev => ({ ...prev, useNotify: e.target.checked }))}
          />
          <span>
            {t('调用已配置的通知渠道（默认关闭）')}
            {!canNotify ? ' · ' + t('仅监控故障触发可选') : !enabledChannels.length ? ' · ' + t('暂无已启用渠道') : ''}
          </span>
        </label>
        {canNotify && d.useNotify && (
          <select
            className="input"
            required
            value={d.channelId}
            onChange={e => setD(prev => ({ ...prev, channelId: e.target.value }))}
          >
            <option value="">{t('请选择已启用通知渠道')}</option>
            {enabledChannels.map(c => (
              <option key={c.id} value={String(c.id)}>
                #{c.id} · {c.kind === 'webhook' ? 'Webhook' : t('邮件告警')} ({c.events.join('/')})
              </option>
            ))}
          </select>
        )}
      </div>

      <div className="row auto-actions">
        <button className="btn btn-primary" disabled={busy || (!d.useTask && !d.useSuggest && !(canNotify && d.useNotify))}>
          {t('保存')}
        </button>
        <button type="button" className="btn" onClick={onCancel}>{t('取消')}</button>
      </div>
    </form>
  )
}

export function AutomationCard() {
  const [rules, setRules] = useState<RuleListItem[]>([])
  const [options, setOptions] = useState<AutomationOptions | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [editing, setEditing] = useState<DraftState | null>(null)

  const [previewRule, setPreviewRule] = useState<RuleListItem | null>(null)
  const [previewEventId, setPreviewEventId] = useState('')
  const [previewResult, setPreviewResult] = useState<Preview | null>(null)

  const [replayRule, setReplayRule] = useState<RuleListItem | null>(null)
  const [replayIds, setReplayIds] = useState('')
  const [replayPreview, setReplayPreview] = useState<ReplayPreview | null>(null)
  const [replayResult, setReplayResult] = useState<ReplayResult | null>(null)

  const [runsRule, setRunsRule] = useState<RuleListItem | null>(null)
  const [runStatus, setRunStatus] = useState<'' | RunStatus>('')
  const [runPage, setRunPage] = useState<RunPage | null>(null)

  async function refresh() {
    setLoading(true)
    try {
      const [listRes, optRes] = await Promise.all([
        request<{ items: RuleListItem[]; timeZone: string; workerEnabled: boolean }>(base),
        request<AutomationOptions>(base + '/options'),
      ])
      setRules(listRes.items)
      setOptions(optRes)
      setError('')
    } catch (e) {
      setError((e as Error).message || t('规则列表加载失败'))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { void refresh() }, [])

  async function perform(fn: () => Promise<void>) {
    setBusy(true)
    setError('')
    setMessage('')
    try {
      await fn()
    } catch (e) {
      setError((e as Error).message || t('操作失败，请重试'))
    } finally {
      setBusy(false)
    }
  }

  async function loadRuns(rule: RuleListItem, status = runStatus, cursor?: string) {
    const qs = new URLSearchParams()
    if (status) qs.set('status', status)
    if (cursor) qs.set('cursor', cursor)
    const page = await request<RunPage>(`${base}/${rule.id}/runs${qs.size ? '?' + qs.toString() : ''}`)
    setRunPage(prev => cursor && prev ? { ...page, items: [...prev.items, ...page.items] } : page)
  }

  function saveRule(spec: Spec, id: number, version: number) {
    void perform(async () => {
      if (id) {
        await request(`${base}/${id}`, { method: 'PATCH', body: JSON.stringify({ ...spec, version }) })
        setMessage(t('规则已更新（不重放历史事件）'))
      } else {
        await request(base, { method: 'POST', body: JSON.stringify(spec) })
        setMessage(t('规则草稿已创建（默认禁用）'))
      }
      setEditing(null)
      await refresh()
    })
  }

  function toggleRule(r: RuleListItem) {
    void perform(async () => {
      const next = r.enabled ? 'disable' : 'enable'
      await request(`${base}/${r.id}/${next}`, { method: 'POST', body: JSON.stringify({ version: r.version }) })
      setMessage(r.enabled ? t('规则已暂停（不再创建新运行）') : t('规则已启用（仅处理之后的新事件）'))
      await refresh()
    })
  }

  function runPreview(useFixture: boolean) {
    if (!previewRule) return
    void perform(async () => {
      const body = useFixture ? { fixture: true } : { eventId: Number(previewEventId) }
      setPreviewResult(await request<Preview>(`${base}/${previewRule.id}/preview`, { method: 'POST', body: JSON.stringify(body) }))
    })
  }

  function parseReplayIds(): number[] {
    return replayIds.split(/[,\s]+/).map(s => Number(s.trim())).filter(n => Number.isSafeInteger(n) && n > 0)
  }

  function runReplay(confirm: boolean) {
    if (!replayRule) return
    const eventIds = parseReplayIds()
    if (!eventIds.length) {
      setError(t('请填写至少一个事件 ID（最多 20 个）'))
      return
    }
    void perform(async () => {
      if (confirm) {
        const res = await request<ReplayResult>(`${base}/${replayRule.id}/replay`, {
          method: 'POST',
          body: JSON.stringify({ version: replayRule.version, eventIds, confirm: true }),
        })
        setReplayResult(res)
        setMessage(t('已提交限量历史回放'))
        await refresh()
      } else {
        setReplayResult(null)
        setReplayPreview(await request<ReplayPreview>(`${base}/${replayRule.id}/replay`, {
          method: 'POST',
          body: JSON.stringify({ eventIds, confirm: false }),
        }))
      }
    })
  }

  function actOnRun(rule: RuleListItem, run: Run, kind: 'retry' | 'cancel') {
    void perform(async () => {
      await request(`${base}/${rule.id}/runs/${run.id}/${kind}`, { method: 'POST', body: JSON.stringify({}) })
      setMessage(kind === 'retry' ? t('已重新排队失败动作（沿用原业务键）') : t('已取消未开始的动作'))
      await Promise.all([loadRuns(rule, runStatus), refresh()])
    })
  }

  return (
    <div className="card sec-card set-card set-stack auto-card">
      <div className="set-card-head">
        <div className="section-title"><Workflow size={14} /> {t('自动化规则')}</div>
        <div className="row auto-actions">
          {options && <span className="set-count-pill">{options.timeZone}</span>}
          {options && !options.workerEnabled && (
            <span className="set-count-pill is-bad">{t('后台执行已关闭')}</span>
          )}
          <button className="btn btn-sm" disabled={busy || !!editing} onClick={() => setEditing(makeDraft())}>
            {t('新建规则')}
          </button>
          <button className="btn btn-sm" disabled={busy} onClick={() => void perform(refresh)}>
            {t('刷新')}
          </button>
        </div>
      </div>

      <div className="sec-hint">
        {t('受控内部规则引擎：只允许创建/关联任务、记录事件标记建议和调用已启用通知渠道；无脚本求值、无任意外发。')}
      </div>

      {message && <div role="status" className="alert">{message}</div>}
      {error && <div role="alert" className="alert alert-danger">{error}</div>}

      {editing && (
        <RuleEditor
          initial={editing}
          options={options}
          busy={busy}
          onSave={saveRule}
          onCancel={() => setEditing(null)}
        />
      )}

      {loading && !rules.length ? (
        <div className="sec-hint">{t('正在加载规则…')}</div>
      ) : !rules.length ? (
        <div className="set-zone sec-hint">{t('尚未创建自动化规则')}</div>
      ) : (
        <div className="set-stack">
          {rules.map(r => (
            <div className="set-zone set-stack auto-item" key={r.id}>
              <div className="set-card-head">
                <div className="auto-title-wrap">
                  <strong>#{r.id} · {r.name}</strong>
                  <span className="set-count-pill">v{r.version}</span>
                  <span className={'set-count-pill ' + (r.enabled ? 'is-ok' : '')}>
                    {r.enabled ? t('已启用') : t('已暂停')}
                  </span>
                </div>
                <div className="row auto-actions">
                  <button className="btn btn-sm" disabled={busy} onClick={() => setEditing(makeDraft(r))}>{t('编辑')}</button>
                  <button className="btn btn-sm" disabled={busy} onClick={() => {
                    setPreviewRule(r); setPreviewResult(null)
                    if (!previewEventId && options?.events.length) setPreviewEventId(String(options.events[0]!.id))
                  }}>{t('试运行')}</button>
                  <button className="btn btn-sm" disabled={busy} onClick={() => toggleRule(r)}>
                    {r.enabled ? t('暂停') : t('启用')}
                  </button>
                  <button className="btn btn-sm" disabled={busy} onClick={() => {
                    setRunsRule(r); setRunStatus(''); void perform(() => loadRuns(r, ''))
                  }}>{t('运行记录')}</button>
                  <button className="btn btn-sm" disabled={busy} onClick={() => {
                    setReplayRule(r); setReplayPreview(null); setReplayResult(null)
                  }}>{t('历史回放')}</button>
                </div>
              </div>
              <div className="auto-meta">
                <span>{t('当')}: {triggerLabel(r.triggerSpec.type)}</span>
                <span>{t('就')}: {r.actionSpecs.map(a => actionLabel(a.id)).join(' + ')}</span>
                <span>{t('最近执行')}: {r.lastRun ? new Date(r.lastRun).toLocaleString() : t('暂无')}</span>
                {r.lastError && <span className="auto-err">{t('最近失败')}: {reasonText(r.lastError)}</span>}
              </div>
              {r.recentRuns.length > 0 && (
                <div className="auto-chips">
                  {r.recentRuns.map(rr => (
                    <span key={rr.id} className="set-count-pill">
                      #{rr.eventId} · {statusLabel(rr.status)} · v{rr.ruleVersion}
                    </span>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {previewRule && (
        <div className="set-zone set-stack auto-panel">
          <div className="set-card-head">
            <strong>{t('只读试运行')} · #{previewRule.id} {previewRule.name}</strong>
            <button className="btn btn-sm" onClick={() => { setPreviewRule(null); setPreviewResult(null) }}>{t('关闭')}</button>
          </div>
          <div className="sec-hint">{t('仅预览匹配结果、受影响对象与去重键，不写入任何任务、事件或回执。')}</div>
          <div className="notify-grid">
            <label className="field">
              <span className="field-label">{t('选择真实事件或输入事件 ID')}</span>
              <input
                className="input"
                type="number"
                min={1}
                placeholder={t('输入事件 ID')}
                value={previewEventId}
                onChange={e => setPreviewEventId(e.target.value)}
              />
            </label>
            {options?.events.length ? (
              <label className="field">
                <span className="field-label">{t('最近事件')}</span>
                <select className="input" value={previewEventId} onChange={e => setPreviewEventId(e.target.value)}>
                  <option value="">{t('请选择事件')}</option>
                  {options.events.map(ev => (
                    <option key={ev.id} value={String(ev.id)}>#{ev.id} · {ev.type} · {ev.summary}</option>
                  ))}
                </select>
              </label>
            ) : null}
          </div>
          <div className="row auto-actions">
            <button className="btn btn-primary btn-sm" disabled={busy || !previewEventId} onClick={() => runPreview(false)}>
              {t('试运行真实事件')}
            </button>
            <button className="btn btn-sm" disabled={busy} onClick={() => runPreview(true)}>
              {t('用安全合成样本试运行')}
            </button>
          </div>
          {previewResult && (
            <div className="set-stack auto-preview-out">
              <div className="auto-meta">
                <strong>{previewResult.matched ? t('匹配成功') : t('未匹配')}</strong>
                <span>{t('事件')} #{previewResult.event.id} · {previewResult.event.type} · {previewResult.event.resourceId}</span>
              </div>
              {previewResult.reasons.length > 0 && (
                <div className="sec-hint">{t('未匹配原因')}: {previewResult.reasons.map(reasonText).join('、')}</div>
              )}
              {previewResult.actions.map(a => (
                <div key={a.id} className="auto-action-row">
                  <span>{actionLabel(a.id)}</span>
                  <span className="sec-hint">{t('去重键')}: <code>{a.operationKey}</code></span>
                  {a.id === 'task' && <span>{a.title} ({priorityText(a.priority)})</span>}
                  {a.id === 'suggest' && <span>{a.status === 'acknowledged' ? t('建议确认') : t('建议解决')}</span>}
                  {a.id === 'notify' && <span>{t('渠道')} #{a.channelId}</span>}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {replayRule && (
        <div className="set-zone set-stack auto-panel">
          <div className="set-card-head">
            <strong>{t('限量历史回放')} · #{replayRule.id} {replayRule.name} (v{replayRule.version})</strong>
            <button className="btn btn-sm" onClick={() => { setReplayRule(null); setReplayPreview(null); setReplayResult(null) }}>{t('关闭')}</button>
          </div>
          <div className="sec-hint">{t('最多 20 个事件 ID（逗号或空格分隔）。请先预览再确认，已存在运行记录的事件会自动去重。')}</div>
          <input
            className="input"
            placeholder="1, 2, 3"
            value={replayIds}
            onChange={e => setReplayIds(e.target.value)}
          />
          <div className="row auto-actions">
            <button className="btn btn-sm" disabled={busy} onClick={() => runReplay(false)}>{t('预览回放')}</button>
            <button className="btn btn-primary btn-sm" disabled={busy || !replayPreview} onClick={() => runReplay(true)}>{t('确认回放')}</button>
          </div>
          {replayPreview && (
            <div className="set-stack">
              {replayPreview.previews.map(p => (
                <div key={p.event.id} className="auto-run-item">
                  <div className="auto-action-row">
                    <span>#{p.event.id} · {p.event.type} · {p.event.resourceId}</span>
                    <span>{replayPreview.alreadyPlanned.includes(p.event.id) ? t('已存在记录') : p.matched ? t('匹配成功') : t('未匹配')}</span>
                  </div>
                  {p.reasons.length > 0 && (
                    <div className="sec-hint">{t('未匹配原因')}: {p.reasons.map(reasonText).join('、')}</div>
                  )}
                  {p.actions.map(a => (
                    <div key={a.id} className="auto-action-row">
                      <span>{actionLabel(a.id)}</span>
                      <span className="sec-hint">{t('去重键')}: <code>{a.operationKey}</code></span>
                      {a.id === 'task' && <span>{a.title} ({priorityText(a.priority)})</span>}
                      {a.id === 'suggest' && <span>{a.status === 'acknowledged' ? t('建议确认') : t('建议解决')}</span>}
                      {a.id === 'notify' && <span>{t('渠道')} #{a.channelId}</span>}
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}
          {replayResult && (
            <div className="sec-hint">
              {t('已计划 {planned}，已跳过 {skipped}，已去重 {existing}', {
                planned: replayResult.planned, skipped: replayResult.skipped, existing: replayResult.existing,
              })}
            </div>
          )}
        </div>
      )}

      {runsRule && (
        <div className="set-zone set-stack auto-panel">
          <div className="set-card-head">
            <strong>{t('运行记录')} · #{runsRule.id} {runsRule.name}</strong>
            <div className="row auto-actions">
              <select
                className="input"
                value={runStatus}
                onChange={e => {
                  const next = e.target.value as '' | RunStatus
                  setRunStatus(next)
                  void perform(() => loadRuns(runsRule, next))
                }}
              >
                <option value="">{t('全部状态')}</option>
                {statuses.map(s => <option key={s} value={s}>{statusLabel(s)}</option>)}
              </select>
              <button className="btn btn-sm" onClick={() => { setRunsRule(null); setRunPage(null) }}>{t('关闭')}</button>
            </div>
          </div>
          {!runPage?.items.length ? (
            <div className="sec-hint">{t('暂无运行记录')}</div>
          ) : (
            <div className="set-stack">
              {runPage.items.map(run => {
                const canCancel = run.actions.some(a => a.status === 'pending' || a.status === 'retrying')
                const canRetry = runsRule.enabled && run.actions.some(a => a.status === 'failed')
                return (
                  <div className="auto-run-item" key={run.id}>
                    <div className="set-card-head">
                      <div className="auto-title-wrap">
                        <strong>#{run.id} · {t('事件')} #{run.eventId}</strong>
                        <span className="set-count-pill">v{run.ruleVersion}</span>
                        <span className="set-count-pill">{statusLabel(run.status)}</span>
                        {run.snapshot.replay && <span className="set-count-pill">{t('回放')}</span>}
                      </div>
                      <div className="row auto-actions">
                        {canRetry && (
                          <button className="btn btn-sm" disabled={busy} onClick={() => actOnRun(runsRule, run, 'retry')}>
                            {t('重试失败')}
                          </button>
                        )}
                        {canCancel && (
                          <button className="btn btn-sm" disabled={busy} onClick={() => actOnRun(runsRule, run, 'cancel')}>
                            {t('取消未开始')}
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="auto-meta">
                      <span>{run.matched ? t('匹配成功') : t('未匹配')}</span>
                      <span>{t('尝试')} {run.attempt}</span>
                      <span>{new Date(run.startedAt).toLocaleString()}</span>
                      {run.error && <span className="auto-err">{reasonText(run.error)}</span>}
                    </div>
                    {run.actions.map(a => (
                      <div className="auto-action-row" key={a.actionId}>
                        <span>{actionLabel(a.actionId)} · {statusLabel(a.status)}</span>
                        <span className="sec-hint">{t('尝试')} {a.attempt}</span>
                        <span className="sec-hint"><code>{a.operationKey}</code></span>
                        {a.receiptRef && <span className="sec-hint">{t('回执')}: <code>{a.receiptRef}</code></span>}
                        {a.retryAt && <span className="sec-hint">{t('下次重试')}: {new Date(a.retryAt).toLocaleString()}</span>}
                        {a.error && <span className="auto-err">{reasonText(a.error)}</span>}
                      </div>
                    ))}
                  </div>
                )
              })}
              {runPage.nextCursor && (
                <button className="btn btn-sm" disabled={busy} onClick={() => void perform(() => loadRuns(runsRule, runStatus, runPage.nextCursor!))}>
                  {t('加载更多')}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
