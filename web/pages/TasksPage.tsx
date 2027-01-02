import { deriveAttemptStage, taskExecutionStates, workId, workLabel, workStates, type TaskExecutionHint, type WorkTrace } from '../../shared/kettu'
import { BASE } from '../lib/base'
import { pathForPage } from '../lib/paths'
import { ProjectFilter } from '../components/ProjectFilter'
import { Relations } from '../components/Relations'
import { SavedViewsBar } from '../components/SavedViewsBar'
import { useSavedView, ViewResultsPanel } from '../components/ViewResultsPanel'
import type { SavedViewDto, TaskViewFilter } from '../../shared/views'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronRight, CircleCheck, ListChecks, Plus, RefreshCw, X } from 'lucide-react'
import { copyText } from '../lib/clipboard'
import { request } from '../lib/api'
import { stamp } from '../lib/format'
import { t } from '../lib/i18n'
import {
  classifySyncFailure,
  EMPTY_TASK_DRAFTS,
  getTaskUpdateFields,
  shouldAutoPollTask,
  shouldDeferTaskUpdate,
  shouldLoadTaskQueue,
  shouldSkipAutoRefresh,
  TASK_DETAIL_POLL_MS,
  type TaskDiffKey,
  type TaskDraftState,
  type TaskRefreshMode,
  type TaskSyncState,
} from '../lib/task-sync'
import { useVisibilityPoll } from '../lib/visibility-poll'
import { Spinner } from '../components/ui'
import { TaskQueuePolicyFields, toLocalDateTime as local, useAssignees } from '../components/TaskDispatchFields'
import { attemptState, confirmTaskApproval, deliveryErrorHint, deliveryStageLabel, derivedWorkStageLabel, eventSummary, executionStateLabel, queuePolicy, queueState, taskExecutionBadge, taskPriorities as priority, taskQuery, taskState as state, taskActivity as activity, workStateLabel as workState } from '../lib/workflow'
import { Picker, ProjectPicker, type Option } from './ProjectPicker'
import '../styles/inbox.css'
import '../styles/tasks.css'

type Link = { id: number; title: string; status: string }
type QueueAttempt = {
  kettu?: WorkTrace
  id: number; taskId: number; agentId: number; agentName?: string; workerIdOpaque: string
  attemptNo: number; fencingEpoch: number; leaseUntil: string; lastHeartbeat: string
  checkpointRef: string | null; externalRunId: string | null; progressSummary: string
  operationId: string | null; state: string; version: number; failureCode: string | null
  retryClass: string | null; releaseReason: string | null; createdAt: string; finishedAt: string | null
}
type QueueSummary = {
  taskId: number; taskVersion: number; queueEnabled: boolean; queuePolicy: string
  queueMaxAttempts: number; queueLeaseTtlS: number; queueFencingEpoch: number
  queueState: string; queueAutoRetry: boolean; externalExecutionStopGuaranteed: boolean
  activeAttempt: QueueAttempt | null; attempts: QueueAttempt[]
}
export type Task = Link & {
  createdAt?: string
  blocker?: string
  projectId?: number; projectName?: string
  version: number; description: string; blocked: boolean; overdue: boolean; priority: string
  assigneeKind: string; assigneeId: string; assigneeName: string; dueDate?: string; dueAt?: string
  queueEnabled?: boolean; queuePolicy?: string; queueMaxAttempts?: number; queueLeaseTtlS?: number
  queueFencingEpoch?: number; queueState?: string; queueAutoRetry?: boolean
  executionState?: string; executionStage?: string | null; executionHint?: TaskExecutionHint
  createdByName: string; sourceKind: string; sourceId?: number; resultNote?: { status: 'none' | 'available' | 'archived' | 'unavailable'; id?: number; archived?: boolean }
  dependencies: Link[]; dependents: Link[]; deliverySummary?: string; reviewNote?: string
  activities: { id: number; action: string; actorKind: string; actorName: string; createdAt: string; taskVersion: number }[]
  progressNotes?: { id: number; actorKind: string; actorName: string; body: string; revertedById: number | null; revertsNoteId: number | null; taskVersion: number; createdAt: string }[]
  sourceEvents?: { id: number; publishSeq: number; type: string; source: string; resourceKind: string; resourceId: string; severity: string; summary: string; occurredAt: string; recordedAt: string }[]
}
type Page<T> = { items: T[]; nextCursor: string | null }
type Props = {
  clearTarget?: () => void
  initialView?: string
  initialExecution?: string
  initialSavedView?: SavedViewDto | null
  onClearInitialSavedView?: () => void
  target?: number
  openNote: (id: number) => void
}
type Save = (path: string, data: object, method?: string) => void

const views = () => ({ today: t('今天'), overdue: t('逾期'), todo: t('待办'), doing: t('进行中'), in_review: t('待我验收'), done: t('已完成'), all: t('全部') })
export const deadline = (row: Task) => row.dueAt ? new Date(row.dueAt).toLocaleString() : row.dueDate
export const assignee = (row: Task) => row.assigneeKind === 'owner' ? t('自己') : row.assigneeName + ' #' + row.assigneeId

export const taskStatuses = () => Object.fromEntries(['todo','doing','in_review','done','cancelled'].map(k => [k, state(k)]))

function TaskPicker({ taskId, note, selected, choose }: {
  taskId?: number; note?: boolean; selected?: Option; choose: (item?: Option) => void
}) {
  const [open, setOpen] = useState(false)
  const statuses: Record<string,string> = note ? { active: t('未完成'), done: t('已完成') } : taskStatuses()
  if (selected) return <div className="task-link">
    <span>{selected.label}</span><button type="button" className="btn btn-sm" onClick={() => choose()}>{t('移除')}</button>
  </div>
  return <details className="task-picker" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>{note ? t('选择成果便签') : t('选择前置任务')}</summary>
    {open && <Picker<Link> path={'/tasks/candidates?kind=' + (note ? 'note' : 'task') + (taskId ? '&taskId=' + taskId : '')}
      label={note ? t('搜索成果便签') : t('搜索前置任务')} statuses={statuses}
      confirm={note ? t('确认成果便签') : taskId ? t('添加前置') : t('确认前置任务')}
      option={r => ({ id: String(r.id), label: '#' + r.id + ' · ' + statuses[r.status] + ' · ' + r.title })}
      link={async (_, item) => choose(item)} />}
  </details>
}

export { useAssignees }

export function Editor({ row, save, inProject, onDirtyChange }: { row?: Task; save: Save; inProject?: boolean; onDirtyChange?: (dirty: boolean) => void }) {
  const { agents, failed } = useAssignees(true)
  const [dependency, setDependency] = useState<Option>()
  const [mode, setMode] = useState(row?.dueDate ? 'date' : row?.dueAt ? 'time' : '')
  const [assigneeVal, setAssigneeVal] = useState(row?.assigneeId ?? 'owner')
  const [queueEnabled, setQueueEnabled] = useState(Boolean(row?.queueEnabled))
  const [policy, setPolicy] = useState(row?.queuePolicy ?? 'manual_only')
  const [autoRetry, setAutoRetry] = useState(Boolean(row?.queueAutoRetry))
  const [leaseTtlS, setLeaseTtlS] = useState(row?.queueLeaseTtlS ?? 300)
  const [maxAttempts, setMaxAttempts] = useState(row?.queueMaxAttempts ?? 1)
  const dirtyRef = useRef(false)
  const markDirty = () => {
    if (!dirtyRef.current) {
      dirtyRef.current = true
      onDirtyChange?.(true)
    }
  }
  const isAgent = assigneeVal !== 'owner'
  const canAutoRetry = policy === 'safe_readonly' || policy === 'idempotent'
  return <form className="task-edit" onInput={markDirty} onChange={markDirty} onSubmit={e => {
    e.preventDefault()
    const data = new FormData(e.currentTarget)
    const who = String(data.get('assignee'))
    const due = String(data.get('due'))
    const enableQueue = who !== 'owner' && queueEnabled
    const ttl = Number(leaseTtlS || row?.queueLeaseTtlS || 300)
    const attempts = Number(maxAttempts || row?.queueMaxAttempts || 1)
    save(row ? '/tasks/' + row.id : '/tasks', {
      title: data.get('title'), description: data.get('description'), priority: data.get('priority'),
      ...(row ? { version: row.version } : dependency ? { dependsOnTaskId: Number(dependency.id) } : {}), ...(who === row?.assigneeId ? {} :
        { assigneeKind: who === 'owner' ? 'owner' : 'agent', assigneeId: who }),
      dueDate: mode === 'date' ? due : null, dueAt: mode === 'time' ? new Date(due).toISOString() : null,
      ...(who !== 'owner' || row?.queueEnabled ? {
        queueEnabled: enableQueue,
        queuePolicy: policy,
        queueLeaseTtlS: Number.isFinite(ttl) ? Math.min(86400, Math.max(30, Math.round(ttl))) : 300,
        queueMaxAttempts: Number.isFinite(attempts) ? Math.min(20, Math.max(1, Math.round(attempts))) : 1,
        queueAutoRetry: canAutoRetry && autoRetry,
      } : {}),
    }, row ? 'PATCH' : 'POST')
  }}>
    <label>{t('任务标题')}<input className="input" name="title" maxLength={200} required defaultValue={row?.title} /></label>
    <label>{t('任务说明')}<textarea className="input" name="description" maxLength={20000} rows={3} defaultValue={row?.description} /></label>
    <div className="task-pair">
      <label>{t('负责人')}<select name="assignee" className="input" value={assigneeVal} onChange={e => setAssigneeVal(e.target.value)}>
        <option value="owner">{t('自己')}</option>
        {row?.assigneeKind === 'agent' && <option value={row.assigneeId}>{assignee(row)}</option>}
        {agents.filter(a => String(a.id) !== row?.assigneeId).map(a => <option value={a.id} key={a.id}>{a.name} #{a.id}</option>)}
      </select></label>
      <label>{t('优先级')}<select name="priority" className="input" defaultValue={row?.priority}>
        {Object.entries(priority()).map(([k,v]) => <option key={k} value={k}>{v}</option>)}
      </select></label>
      <label>{t('截止方式')}<select className="input" value={mode} onChange={e => setMode(e.target.value)}>
        <option value="">{t('无截止时间')}</option><option value="date">{t('自然日（上海）')}</option>
        <option value="time">{t('精确时刻（本地）')}</option>
      </select></label>
      {mode && <label>{t('截止时间')}<input key={mode} name="due" className="input" required
        type={mode === 'date' ? 'date' : 'datetime-local'} step={mode === 'date' ? 1 : 'any'}
        defaultValue={mode === 'date' ? row?.dueDate ?? '' : row?.dueAt ? local(row.dueAt) : ''} /></label>}
    </div>
    {isAgent && <div className="task-queue-config">
      <label className="task-queue-check"><input type="checkbox" checked={queueEnabled} onChange={e => setQueueEnabled(e.target.checked)} />
        <span>{t('允许该 Agent 自动领取')}</span></label>
      {queueEnabled && <TaskQueuePolicyFields
        policy={policy} onPolicyChange={setPolicy}
        autoRetry={autoRetry} onAutoRetryChange={setAutoRetry}
        leaseTtlS={leaseTtlS} onLeaseTtlSChange={setLeaseTtlS}
        maxAttempts={maxAttempts} onMaxAttemptsChange={setMaxAttempts}
      />}
    </div>}
    {!row && !inProject && <TaskPicker selected={dependency} choose={item => { markDirty(); setDependency(item) }} />}
    {failed && <div role="alert">{t('负责人列表加载失败')}</div>}
    <button className="btn btn-primary">{row ? t('保存修改') : t('创建任务')}</button>
  </form>
}

function QueueSection({ row, queue, queueError, reason, onReasonChange, save }: {
  row: Task; queue?: QueueSummary; queueError: boolean; reason: string; onReasonChange: (v: string) => void; save: Save
}) {
  if (!shouldLoadTaskQueue(row) && !queue?.attempts?.length && !queue?.activeAttempt) return null
  const latest = queue?.activeAttempt ?? queue?.attempts?.[0]
  const qState = queue?.queueState ?? row.queueState ?? 'idle'
  const closed = ['done', 'cancelled'].includes(row.status)
  const latestStage = latest ? deriveAttemptStage(latest) : null
  const isDeliveryIssue = latestStage === 'delivery_blocked' || latestStage === 'delivered_unconfirmed'
  const isDelivering = latestStage === 'delivering'
  const latestStateLabel = latest
    ? (isDeliveryIssue || isDelivering ? derivedWorkStageLabel(latestStage!) : attemptState(latest.state))
    : ''
  const fmtUtc = (iso: string) => new Date(iso).toISOString().slice(0, 19).replace('T', ' ')
  return <section className="task-queue-section">
    <h4>{t('执行队列与租约')}</h4>
    <div className="ib-meta">
      <span className={qState === 'unknown' || qState === 'failed' || isDeliveryIssue ? 'ib-high' : 'ib-source'}>
        {isDeliveryIssue ? derivedWorkStageLabel(latestStage!) : queueState(qState)}
      </span>
      <span>{queuePolicy(queue?.queuePolicy ?? row.queuePolicy ?? 'manual_only')}</span>
      <span>{t('租约时长（秒）')} {queue?.queueLeaseTtlS ?? row.queueLeaseTtlS ?? 300}s</span>
      <span>{t('隔离纪元')} #{queue?.queueFencingEpoch ?? row.queueFencingEpoch ?? 0}</span>
      <span>{t('尝试上限')} {queue?.queueMaxAttempts ?? row.queueMaxAttempts ?? 1}</span>
    </div>
    {qState === 'unknown' && <div className="task-warning" role="alert">
      {t('执行状态未知 / 待恢复：租约已过期，原执行端已失去写入权。请核对结果后再收回、重试或取消。')}
    </div>}
    {latestStage === 'delivery_blocked' && latest?.kettu?.deliveryError && <div className="task-warning" role="alert">
      {t('交付阻塞（待对账）')} · {deliveryStageLabel(latest.kettu.deliveryStage ?? '')} · <code>{latest.kettu.deliveryError}</code> — {deliveryErrorHint(latest.kettu.deliveryError)}
    </div>}
    {latestStage === 'delivered_unconfirmed' && <div className="task-warning" role="alert">
      {t('已收到外部回复但暂未提交验收，当前暂未确认 / 等待恢复。请先核对外部工作记录和调度器状态，不要盲目重派。')}
    </div>}
    <p className="task-queue-notice">{t('取消、重派或撤销令牌会立即拒绝旧尝试的写入，但无法保证停止已在外部开始的操作。')}</p>
    {queueError && <div className="task-warning" role="alert">{t('队列信息加载失败')}</div>}
    {latest && <div className="task-queue-attempt">
      <div className="ib-meta">
        <strong className={isDeliveryIssue ? 'ib-high' : undefined}>#{latest.attemptNo} · {latestStateLabel}</strong>
        <span>{t('尝试版本')} v{latest.version}</span>
        <span>{latest.agentName || ('#' + latest.agentId)} / {latest.workerIdOpaque}</span>
        <span>{t('隔离纪元')} #{latest.fencingEpoch}</span>
      </div>
      {latest.progressSummary && <p>{latest.progressSummary}</p>}
      <div className="ib-meta">
        <span>{t('最后成功观察')} (UTC): {fmtUtc(latest.lastHeartbeat)}</span>
        <span>{t('租约截止')} (UTC): {fmtUtc(latest.leaseUntil)}</span>
        {latest.checkpointRef && <span>{t('检查点')}: <code>{latest.checkpointRef}</code></span>}
        {!latest.kettu && latest.externalRunId && <span>{t('外部运行 ID')}: <code>{latest.externalRunId}</code></span>}
        {!latest.kettu && latest.operationId && <span>{t('业务操作 ID')}: <code>{latest.operationId}</code></span>}
        {latest.failureCode && <span className="ib-high">{t('失败代码')}: <code>{latest.failureCode}</code></span>}
        {latest.kettu?.deliveryError && <span className="ib-high">{t('阻塞代码')}: <code>{latest.kettu.deliveryError}</code></span>}
      </div>
    </div>}
    {!closed && <div className="task-queue-controls">
      <input className="input" maxLength={500} placeholder={t('操作理由（可选）')} value={reason} onChange={e => onReasonChange(e.target.value)} />
      <div className="ib-actions">
        <button type="button" className="btn btn-sm" onClick={() => save('/tasks/' + row.id + '/attempts/release', { version: row.version, reason })}>{t('收回租约')}</button>
        {row.assigneeKind === 'agent' && <button type="button" className="btn btn-sm" disabled={row.blocked}
          onClick={() => save('/tasks/' + row.id + '/attempts/retry', { version: row.version, reason })}>{t('重新入队重试')}</button>}
        <button type="button" className="btn btn-sm" onClick={() => save('/tasks/' + row.id + '/attempts/cancel', { version: row.version, reason })}>{t('取消队列尝试')}</button>
      </div>
    </div>}
    {!!queue?.attempts?.length && <ol className="task-queue-history">{queue.attempts.map(a => <li key={a.id}>
      <span>#{a.attemptNo} · {attemptState(a.state)} · {a.workerIdOpaque} · e{a.fencingEpoch} · v{a.version}{a.failureCode ? ' · ' + a.failureCode : ''}{a.kettu?.deliveryError ? ' · ' + a.kettu.deliveryError : ''}</span>
      {a.id !== latest?.id && <WorkLinks attempt={a} />}
      <time>{new Date(a.finishedAt ?? a.lastHeartbeat).toLocaleString()}</time>
    </li>)}</ol>}
  </section>
}

function CopyId({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false)
  return <button type="button" className="btn btn-sm task-work-copy"
    onClick={async () => {
      if (await copyText(value)) {
        setCopied(true)
        window.setTimeout(() => setCopied(false), 1500)
      }
    }}>{copied ? t('已复制') : label}</button>
}

function WorkLinks({ attempt }: { attempt: QueueAttempt }) {
  const { externalRunId, kettu, checkpointRef, operationId, progressSummary } = attempt
  const legacy = operationId?.startsWith('kd-') && checkpointRef === operationId &&
    workStates.some(state => progressSummary === 'Kettu ' + state)
  if (!kettu && !legacy) return null
  if (!workId(externalRunId)) return <span>{t('请求编号不可用')}</span>
  const sessionId = kettu?.sessionId
  return <div className="task-work-links">
    <span className="task-work-link">Request <a href={'kettu://request/' + externalRunId}>{externalRunId}</a>
      <CopyId value={externalRunId} label={t('复制')} /></span>
    {workId(sessionId)
      ? <span className="task-work-link">Session <a href={'kettu://session/' + sessionId}>{sessionId}</a>
        <CopyId value={sessionId} label={t('复制')} /></span>
      : <span>{t('会话未建立或未返回有效编号')}</span>}
  </div>
}

function ExternalWork({ row, queue, queueError }: { row: Task; queue?: QueueSummary; queueError: boolean }) {
  const a = queue?.activeAttempt ?? queue?.attempts[0]
  if (!a && !shouldLoadTaskQueue(row)) return null
  const trace = a?.kettu
  const active = a && ['leased', 'running'].includes(a.state)
  const stale = active && Date.parse(a.leaseUntil) <= Date.now()
  const derivedStage = a ? deriveAttemptStage(a) : null
  const deliveryBlocked = derivedStage === 'delivery_blocked'
  const deliveredUnconfirmed = derivedStage === 'delivered_unconfirmed'
  const delivering = derivedStage === 'delivering'
  const warning = stale || queueError || queue?.queueState === 'unknown' ||
    deliveryBlocked || deliveredUnconfirmed ||
    ['failed', 'expired', 'cancelled'].includes(a?.state ?? '') ||
    ['failed', 'expired', 'cancelled', 'approval_timeout'].includes(trace?.status ?? '')
  const timeline: [string, string, string | undefined][] = [['created', t('任务创建'), row.createdAt]]
  if (a) {
    timeline.push(['claimed', t('领取时间'), a.createdAt])
    if (trace) {
      for (const key of workStates) {
        if (trace.firstSeen[key]) timeline.push(['work:' + key, workState(key), trace.firstSeen[key]])
      }
      if (trace.deliveryFailedAt) timeline.push(['delivery_blocked', t('交付阻塞（待对账）'), trace.deliveryFailedAt])
    }
    // claim 也初始化 last_heartbeat，只有续期后才把它展示为心跳。
    if (a.state === 'running' || a.lastHeartbeat !== a.createdAt) timeline.push(['heartbeat', t('最近心跳'), a.lastHeartbeat])
    if (a.finishedAt) timeline.push(['finished', a.state === 'submitted' ? t('已回传待验收') : attemptState(a.state), a.finishedAt])
  }
  const dates = timeline.filter(([, , date]) => date && Number.isFinite(Date.parse(date)))
    .sort((x, y) => Date.parse(x[2]!) - Date.parse(y[2]!))
  const hostLabel = trace && workLabel(trace.hostLabel) && trace.hostLabel.toLowerCase() !== 'local' ? trace.hostLabel : ''
  const fmtUtc = (iso: string) => new Date(iso).toISOString().slice(0, 19).replace('T', ' ')
  const lastObserved = a ? (a.state === 'running' || a.lastHeartbeat !== a.createdAt ? a.lastHeartbeat : a.createdAt) : null
  const leaseExpired = stale || a?.state === 'expired' || row.executionHint?.failureCode === 'lease_expired'
  return <section className="task-work">
    <h4>{t('外部 Agent 执行')} · UTC</h4>
    {deliveryBlocked && trace?.deliveryError && <div role="alert" className="task-warning">
      <strong>{t('交付阻塞（待对账）')}</strong> · {deliveryStageLabel(trace.deliveryStage ?? '')} · <code>{trace.deliveryError}</code>
      <div className="task-queue-notice">{deliveryErrorHint(trace.deliveryError)}</div>
      <div className="task-queue-notice">{t('建议下一步：在 Kettu 按请求/会话编号核对原回复；若租约仍有效且仅校验或回传受阻，可在调度器状态页执行「基于原回复重试交付」（不会重派）；否则请在 Pinfolio 收回或处理租约。')}</div>
    </div>}
    {deliveredUnconfirmed && <div role="alert" className="task-warning">
      <strong>{t('暂未确认 / 等待恢复')}</strong> · {t('已收到外部回复，但尚未生成成果便签或提交验收。')}
      <div className="task-queue-notice">{t('若调度器因网络不可达未能回传阻塞原因，系统不会伪造成功或失败；请在租约到期前核对调度器状态与 Kettu 工作记录，勿重复派发。')}</div>
    </div>}
    {delivering && <div role="status" className="task-queue-notice">
      <strong>{t('回复已收 · 成果校验中')}</strong> · {t('正在校验回复、写入成果便签并提交验收。')}
    </div>}
    {leaseExpired && !deliveryBlocked && !deliveredUnconfirmed && <div role="alert" className="task-warning">{t('租约已过期 · 状态未知 / 待恢复：原执行端租约已失效，未计入「执行中」。请核对外部工作记录后再收回、重试或取消。')}</div>}
    {!leaseExpired && warning && !deliveryBlocked && !deliveredUnconfirmed && <div role="alert" className="task-warning">{t('执行失败、租约异常或状态未知，请核对工作和租约后人工处理。')}</div>}
    {trace && <div className="ib-meta">
      <strong className={trace.status === 'waiting_user' || warning ? 'ib-high' : 'ib-source'}>
        {deliveryBlocked || deliveredUnconfirmed || delivering
          ? derivedWorkStageLabel(derivedStage!)
          : t('最近确认') + ' · ' + workState(trace.status)}
      </strong>
      <span>Bot · {[trace.botName, trace.handle, workId(trace.botId) ? trace.botId : ''].filter(v => workLabel(v) || workId(v)).filter(Boolean).join(' / ')}</span>
      <span>{t('执行主机')} · local{hostLabel ? ' · ' + hostLabel : ''}</span>
      <span>{t('选定项目')} · {workLabel(trace.project) ? trace.project : '—'}</span>
    </div>}
    {a && <div className="ib-meta">
      {lastObserved && <span>{t('最后成功观察')} · {fmtUtc(lastObserved)}</span>}
      <span>{t('租约到期')} · {fmtUtc(a.leaseUntil)}</span>
    </div>}
    {trace?.status === 'waiting_user' && active && <div role="alert" className="task-warning">{t('等待授权，请到 Kettu 核对请求。')}</div>}
    {a && <WorkLinks attempt={a} />}
    <ol>{dates.map(([id, name, date]) => <li key={id}>
      <span>{name}</span><time dateTime={date}>{fmtUtc(date!)}</time>
    </li>)}</ol>
    {a && <details className="task-work-details">
      <summary>{t('技术细节（脱敏）')}</summary>
      <div className="ib-meta">
        <span>Attempt #{a.id} · e{a.fencingEpoch} · v{a.version}</span>
        <span>Worker: {workId(a.workerIdOpaque) ? a.workerIdOpaque : '—'}</span>
        {workId(a.operationId) && <span>Operation: <code>{a.operationId}</code></span>}
        {trace?.deliveryStage && <span>{t('阻塞阶段')}: <code>{trace.deliveryStage}</code></span>}
        {trace?.deliveryError && <span>{t('阻塞代码')}: <code>{trace.deliveryError}</code></span>}
        {trace?.deliveryFailedAt && <span>{t('阻塞时间')}: {fmtUtc(trace.deliveryFailedAt)}</span>}
      </div>
    </details>}
    {!trace && <p className="task-queue-notice">{t('暂无结构化工作回执，无法确认外部执行阶段。')}</p>}
    <p className="task-queue-notice">{t('时间来自任务和租约记录。工作阶段按调度器回报首次入库时间显示，心跳不代表 Bot 正在执行。')}</p>
    {(trace || a?.operationId?.startsWith('kd-')) && <p className="task-queue-notice">
      {t('主机在线状态不可用。请在执行主机或配对客户端打开绑定 Bot → 右侧任务 / 工作记录。链接不可用时复制编号。独立请求不进入主聊天，私有会话请查 Bot 工作区和归档。缺项不能证明未执行。')}
    </p>}
  </section>
}

function Details({ row, queue, queueError, editorResetSeq, onDraftChange, save, openNote, open, refresh }: Props & {
  refresh: () => void; row: Task; queue?: QueueSummary; queueError: boolean; editorResetSeq: number
  onDraftChange: (drafts: TaskDraftState) => void; save: Save; open: (id: number) => void
}) {
  const [summary, setSummary] = useState('')
  const [note, setNote] = useState<Option>()
  const [reason, setReason] = useState('')
  const [noteBody, setNoteBody] = useState('')
  const [queueReason, setQueueReason] = useState('')
  const [editing, edit] = useState(false)
  const [editorDirty, setEditorDirty] = useState(false)
  useEffect(() => {
    setEditorDirty(false)
  }, [editorResetSeq, editing])
  useEffect(() => {
    onDraftChange({
      editorDirty: editing && editorDirty,
      noteBody,
      summary,
      hasResultNote: Boolean(note),
      reason,
      queueReason,
    })
  }, [editing, editorDirty, noteBody, summary, note, reason, queueReason, onDraftChange])
  const path = '/tasks/' + row.id
  const post = (action: string, data = {}, method = 'POST') => save(path + action, { version: row.version, ...data }, method)
  const active = ['doing','todo'].includes(row.status)
  const closed = ['done','cancelled'].includes(row.status)
  const unavailable = row.resultNote?.status === 'unavailable'
  return <>
    <div className="ib-meta"><span className="ib-source">{state(row.status)}</span>{assignee(row)} · {priority()[row.priority]}
      <span className={row.overdue ? 'ib-high' : ''}>{deadline(row) || t('无截止时间')}</span></div>
    <h3>{row.title}</h3>
    <ExternalWork row={row} queue={queue} queueError={queueError} />
    <Relations kind="task" id={row.id} />
    {row.blocked && <div className="task-warning" role="status">{t('前置任务尚未完成。取消前置任务后仍需移除依赖。')}</div>}
    <section><h4>{t('要求')}</h4>
      {editing ? <Editor key={row.id + ':' + editorResetSeq} row={row} save={save} onDirtyChange={setEditorDirty} /> : <pre>{row.description}</pre>}
      {active && <button className="btn btn-sm" onClick={() => edit(!editing)}>{editing ? t('取消编辑') : t('编辑任务')}</button>}
    </section>
    <section><h4>{t('资料')}</h4>
      <ProjectPicker taskId={row.id} refresh={refresh} />
      {row.sourceKind === 'inbox' && <p>{t('收件箱')} #{row.sourceId}</p>}
      {row.sourceKind === 'note' && <button className="btn" onClick={() => openNote(row.sourceId!)}>{t('来源便签')} #{row.sourceId}</button>}
      {!!row.sourceEvents?.length && <div className="task-source-events">
        <strong>{t('来源事件')}</strong>
        <ul>{row.sourceEvents.map(ev => <li key={ev.id}>#{ev.id} · {eventSummary(ev)} <code>{ev.type}</code></li>)}</ul>
      </div>}
      <strong>{t('前置任务')}</strong>
      {row.dependencies.map(dep => <div className="task-link" key={dep.id}>
        <button className="ib-result" onClick={() => open(dep.id)}>#{dep.id} {dep.title} · {state(dep.status)}</button>
        {!closed && <button className="btn btn-sm" onClick={() => post('/dependencies/' + dep.id, {}, 'DELETE')}>{t('移除前置')}</button>}
      </div>)}
      {!closed && <TaskPicker taskId={row.id} choose={item => {
        if (item) post('/dependencies', { dependsOnTaskId: Number(item.id) })
      }} />}
      {row.dependents.map(d => <button className="ib-result" key={d.id} onClick={() => open(d.id)}>{t('后续任务')} #{d.id} {d.title}</button>)}
    </section>
    <section><h4>{t('进展')}</h4>
      {row.status === 'todo' && <button className="btn" disabled={row.blocked} onClick={() => post('',{status:'doing'},'PATCH')}>{t('开始任务')}</button>}
      <ol>{row.activities.map(a => <li key={a.id}>v{a.taskVersion} · {a.actorKind === 'owner' ? t('自己') : a.actorName} · {activity(a.action)}
        <time>{new Date(a.createdAt).toLocaleString()}</time></li>)}</ol>
      <strong>{t('普通进度备注')}</strong>
      <div className="task-link">
        <input className="input" maxLength={4000} placeholder={t('输入纯文本进度备注（不含附件）')}
          value={noteBody} onChange={e => setNoteBody(e.target.value)} />
        <button className="btn btn-sm" disabled={closed || !noteBody.trim()} onClick={() => post('/notes', { body: noteBody })}>{t('保存备注')}</button>
      </div>
      {!!row.progressNotes?.length && <ol>{row.progressNotes.map(pn => <li key={pn.id}>
        <span className={pn.revertedById ? 'collab-reverted' : ''}>#{pn.id} · {pn.actorName} · {pn.body}</span>
        {pn.revertedById ? <span className="proj-badge">{t('已撤销补偿')}</span>
          : pn.revertsNoteId ? <span className="proj-badge">{t('补偿撤销记录')}</span>
            : pn.taskVersion === row.version ? <button className="btn btn-sm" onClick={() => post('/notes/' + pn.id + '/undo')}>{t('撤销此备注')}</button> : null}
      </li>)}</ol>}
    </section>
    <QueueSection row={row} queue={queue} queueError={queueError} reason={queueReason} onReasonChange={setQueueReason} save={save} />
    <section><h4>{t('交付')}</h4>
      {row.deliverySummary && <pre>{row.deliverySummary}</pre>}
      {unavailable ? <div role="alert" className="task-warning">{t('成果便签不可用，请在验收前核实交付内容。')}</div> :
        row.resultNote?.status === 'archived' && row.resultNote.id ? <>
          <button className="btn" onClick={() => openNote(row.resultNote!.id!)}>
            {t('成果便签')} #{row.resultNote.id} · {t('已归档 · 只读')}
          </button>
          <div className="task-queue-notice" role="status">{t('该成果便签已归档，仍保留原任务关联，可点击只读查看；归档不等同于删除。')}</div>
        </> :
        row.resultNote?.id && <button className="btn" onClick={() => openNote(row.resultNote!.id!)}>{t('成果便签')} #{row.resultNote.id}</button>}
      {active && <>
        <label>{t('交付说明')}<textarea className="input" rows={2} maxLength={4000} value={summary} onChange={e => setSummary(e.target.value)} /></label>
        <TaskPicker note selected={note} choose={setNote} />
        <button className="btn btn-primary" disabled={row.blocked || (!summary.trim() && !note)}
          onClick={() => post('/submit',{summary,resultNoteId: note ? Number(note.id) : null})}>{t('提交验收')}</button>
      </>}
    </section>
    <section><h4>{t('决策')}</h4>
      {row.reviewNote && <pre>{row.reviewNote}</pre>}
      {(closed || row.status === 'in_review') && <label>{closed ? t('重开理由（必填）') : t('退回理由（必填）')}
        <textarea className="input" maxLength={2000} rows={2} value={reason} onChange={e => setReason(e.target.value)} /></label>}
      <div className="ib-actions">
        {closed ? <button className="btn" disabled={!reason.trim()} onClick={() => post('/reopen',{reason})}>{t('重新开启')}</button> : <>
          <button className="btn" onClick={() => post('/cancel')}>{t('取消任务')}</button>
          {row.status === 'in_review' && <button className="btn" disabled={row.blocked || !reason.trim()} onClick={() => post('/reject',{reason})}>{t('退回修改')}</button>}
          {(row.status === 'in_review' || row.assigneeKind === 'owner') && <button className="btn btn-primary" disabled={row.blocked}
            onClick={() => { if (confirmTaskApproval(row.resultNote)) post('/approve') }}>
            <CircleCheck size={15} />{row.status === 'in_review' ? t('验收通过') : t('确认完成')}</button>}
        </>}
      </div>
    </section>
  </>
}

type PendingUpdate = {
  task: Task
  queue?: QueueSummary
  fetchedAt: string
  queueFailed: boolean
}

function renderDiffRow(field: TaskDiffKey, current: Task, next: Task, currentQueue?: QueueSummary, nextQueue?: QueueSummary) {
  const nextAttempt = nextQueue?.activeAttempt ?? nextQueue?.attempts?.[0]
  switch (field) {
    case 'status':
      return <div key={field}><dt>{t('状态')}</dt><dd>{state(current.status)} → {state(next.status)}</dd></div>
    case 'queueState':
      return <div key={field}><dt>{t('队列状态')}</dt><dd>{queueState(currentQueue?.queueState ?? current.queueState ?? 'idle')} → {queueState(nextQueue?.queueState ?? next.queueState ?? 'idle')}</dd></div>
    case 'assignee':
      return <div key={field}><dt>{t('负责人')}</dt><dd>{assignee(current)} → {assignee(next)}</dd></div>
    case 'priority':
      return <div key={field}><dt>{t('优先级')}</dt><dd>{priority()[current.priority]} → {priority()[next.priority]}</dd></div>
    case 'title':
      return <div key={field}><dt>{t('标题')}</dt><dd>{next.title}</dd></div>
    case 'description':
      return <div key={field}><dt>{t('任务说明')}</dt><dd>{next.description || t('暂无')}</dd></div>
    case 'delivery':
      return <div key={field}><dt>{t('交付说明')}</dt><dd>{next.deliverySummary || t('暂无')}</dd></div>
    case 'review':
      return <div key={field}><dt>{t('决策')}</dt><dd>{next.reviewNote || t('暂无')}</dd></div>
    case 'progress':
      return <div key={field}><dt>{t('最新进展')}</dt><dd>{nextAttempt
        ? `#${nextAttempt.attemptNo} · v${nextAttempt.version} · ${attemptState(nextAttempt.state)}${nextAttempt.progressSummary ? ' — ' + nextAttempt.progressSummary : ''}${nextAttempt.checkpointRef ? ` (${nextAttempt.checkpointRef})` : ''}`
        : t('暂无')}</dd></div>
  }
}

export function Panel({ target, open, close, changed, openNote, onCreated }: Props & {
  open: (id: number) => void; close: () => void; changed: () => void; onCreated?: (id: number) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [row, setRow] = useState<Task>()
  const [queue, setQueue] = useState<QueueSummary>()
  const [queueError, setQueueError] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [stale, setStale] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [syncState, setSyncState] = useState<TaskSyncState>('idle')
  const [lastSyncedAt, setLastSyncedAt] = useState<string>()
  const [pendingUpdate, setPendingUpdate] = useState<PendingUpdate | null>(null)
  const [inspectOpen, setInspectOpen] = useState(false)
  const [editorResetSeq, setEditorResetSeq] = useState(0)
  const retry = useRef<{ path: string; init: RequestInit } | null>(null)
  const draftsRef = useRef<TaskDraftState>(EMPTY_TASK_DRAFTS)
  const rowRef = useRef<Task | undefined>(undefined)
  const queueRef = useRef<QueueSummary | undefined>(undefined)
  const busyRef = useRef(false)
  const syncStateRef = useRef<TaskSyncState>('idle')
  const reqSeqRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const inFlightRef = useRef(false)
  const lastAttemptAtRef = useRef(0)
  const mountedRef = useRef(true)

  rowRef.current = row
  queueRef.current = queue
  busyRef.current = busy
  syncStateRef.current = syncState

  const handleDraftChange = useCallback((drafts: TaskDraftState) => {
    draftsRef.current = drafts
  }, [])

  const runRefresh = useCallback(async (mode: TaskRefreshMode) => {
    if (!target || !mountedRef.current) return
    if (mode === 'auto') {
      if (document.visibilityState !== 'visible') return
      if (busyRef.current || retry.current) return
      if (!shouldAutoPollTask(rowRef.current, queueRef.current)) return
      if (shouldSkipAutoRefresh({
        inFlight: inFlightRef.current,
        lastAttemptAt: lastAttemptAtRef.current,
        now: Date.now(),
      })) return
    } else if (abortRef.current) {
      abortRef.current.abort()
    }

    const seq = ++reqSeqRef.current
    const controller = new AbortController()
    abortRef.current = controller
    inFlightRef.current = true
    lastAttemptAtRef.current = Date.now()
    setSyncing(true)

    const currentRow = rowRef.current
    const currentQueue = queueRef.current
    const fetchAttempts = (signal: AbortSignal) =>
      request<QueueSummary>('/tasks/' + target + '/attempts', { signal }).then(
        data => ({ ok: true as const, data }),
        err => ({ ok: false as const, err }),
      )

    const initialQueuePromise = currentRow && shouldLoadTaskQueue(currentRow)
      ? fetchAttempts(controller.signal)
      : null

    try {
      const nextTask = await request<Task>('/tasks/' + target, { signal: controller.signal })
      if (!mountedRef.current || controller.signal.aborted || seq !== reqSeqRef.current) return

      let nextQueue: QueueSummary | undefined
      let queueFailed = false
      let queueFailureErr: unknown
      if (shouldLoadTaskQueue(nextTask)) {
        const qRes = await (initialQueuePromise ?? fetchAttempts(controller.signal))
        if (!mountedRef.current || controller.signal.aborted || seq !== reqSeqRef.current) return
        if (qRes.ok) {
          nextQueue = qRes.data
        } else {
          queueFailed = true
          queueFailureErr = qRes.err
          nextQueue = currentQueue
        }
      }

      const fetchedAt = new Date().toISOString()
      if (shouldDeferTaskUpdate(currentRow?.version, nextTask.version, draftsRef.current, mode)) {
        setPendingUpdate({ task: nextTask, queue: nextQueue, fetchedAt, queueFailed })
        setQueueError(queueFailed)
        if (!retry.current) setError('')
        if (queueFailed) {
          setSyncState(classifySyncFailure(queueFailureErr) === 'offline' ? 'offline' : 'partial')
        } else {
          setSyncState('synced')
          setLastSyncedAt(fetchedAt)
        }
      } else {
        setRow(nextTask)
        setQueue(nextQueue)
        setQueueError(queueFailed)
        setPendingUpdate(null)
        setInspectOpen(false)
        setStale(false)
        if (!retry.current) setError('')
        if (queueFailed) {
          setSyncState(classifySyncFailure(queueFailureErr) === 'offline' ? 'offline' : 'partial')
        } else {
          setSyncState('synced')
          setLastSyncedAt(fetchedAt)
        }
      }
    } catch (err) {
      if (!mountedRef.current || controller.signal.aborted || seq !== reqSeqRef.current) return
      const kind = classifySyncFailure(err)
      setSyncState(kind)
      if (!rowRef.current) {
        setError(t('加载失败，重试'))
      }
    } finally {
      if (seq === reqSeqRef.current) {
        inFlightRef.current = false
        abortRef.current = null
        if (mountedRef.current) setSyncing(false)
      }
    }
  }, [target])

  const applyPendingUpdate = () => {
    if (!pendingUpdate) return
    if (draftsRef.current.editorDirty && !window.confirm(t('应用服务端新版会重置正在编辑的任务表单，其他文本草稿将保留。继续？'))) {
      return
    }
    setEditorResetSeq(n => n + 1)
    setRow(pendingUpdate.task)
    setQueue(pendingUpdate.queue)
    setQueueError(pendingUpdate.queueFailed)
    if (!pendingUpdate.queueFailed) {
      setLastSyncedAt(pendingUpdate.fetchedAt)
      setSyncState('synced')
    }
    setPendingUpdate(null)
    setInspectOpen(false)
    setStale(false)
    if (!retry.current) setError('')
  }

  useLayoutEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [])

  useEffect(() => {
    mountedRef.current = true
    draftsRef.current = EMPTY_TASK_DRAFTS
    retry.current = null
    setRow(undefined)
    setQueue(undefined)
    setQueueError(false)
    setError('')
    setStale(false)
    setPendingUpdate(null)
    setInspectOpen(false)
    setLastSyncedAt(undefined)
    setSyncState('idle')
    setEditorResetSeq(0)
    if (target) void runRefresh('initial')
    return () => {
      mountedRef.current = false
      reqSeqRef.current += 1
      abortRef.current?.abort()
      abortRef.current = null
      inFlightRef.current = false
    }
  }, [target, runRefresh])

  const autoPollEnabled = Boolean(target && target > 0 && !busy && !retry.current && shouldAutoPollTask(row, queue))
  useVisibilityPoll(() => { void runRefresh('auto') }, TASK_DETAIL_POLL_MS, autoPollEnabled)

  useEffect(() => {
    if (!target || target <= 0) return
    const onFocus = () => { void runRefresh('auto') }
    const onOnline = () => {
      if (busyRef.current || retry.current) return
      if (syncStateRef.current === 'offline' || syncStateRef.current === 'error' || syncStateRef.current === 'partial') {
        void runRefresh('manual')
      } else {
        void runRefresh('auto')
      }
    }
    window.addEventListener('focus', onFocus)
    window.addEventListener('online', onOnline)
    return () => {
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('online', onOnline)
    }
  }, [target, runRefresh])

  async function send(path: string, init: RequestInit) {
    reqSeqRef.current += 1
    abortRef.current?.abort()
    abortRef.current = null
    inFlightRef.current = false
    setSyncing(false)
    setBusy(true)
    setError('')
    try {
      const result = await request<{id?:number; taskId?:number; version:number}>(path, init)
      const savedId = result?.id ?? result?.taskId
      if (!savedId || !result.version) throw new Error()
      retry.current = null
      if (!target && onCreated) {
        onCreated(savedId)
        close()
        return
      }
      changed()
      if (target) {
        draftsRef.current = EMPTY_TASK_DRAFTS
        setRow(undefined)
        setQueue(undefined)
        setQueueError(false)
        setPendingUpdate(null)
        setInspectOpen(false)
        setStale(false)
        setSyncState('idle')
        setLastSyncedAt(undefined)
        void runRefresh('initial')
      } else {
        open(savedId)
      }
    } catch (e) {
      const status = (e as {status?:number}).status
      if (!status || status >= 500 || status === 408) {
        retry.current = {path,init}
        setError(t('待核对，已保留本次请求。'))
      } else {
        retry.current = null
        setStale(status === 409)
        setError(status === 409 ? t('任务已变更或依赖冲突，请刷新核对。') : t('未能保存，请检查输入和权限。'))
      }
    } finally { setBusy(false) }
  }
  const save: Save = (path,data,method='POST') => void send(path, {method,body:JSON.stringify(data),headers:{'Idempotency-Key':crypto.randomUUID()}})
  const hasDetail = Boolean(target && target > 0)
  const syncIsStale = syncState === 'offline' || syncState === 'error' || syncState === 'partial'
  const syncedTime = lastSyncedAt ? stamp(lastSyncedAt) : ''
  const syncLabel = syncState === 'offline'
    ? (syncedTime ? t('离线 · 显示旧快照（更新于 {time}）', { time: syncedTime }) : t('离线 · 尚未同步'))
    : syncState === 'error'
      ? (syncedTime ? t('刷新失败 · 显示旧快照（更新于 {time}）', { time: syncedTime }) : t('加载失败，重试'))
      : syncState === 'partial'
        ? (syncedTime ? t('队列租约刷新失败 · 显示旧租约（更新于 {time}）', { time: syncedTime }) : t('队列租约刷新失败 · 显示旧快照'))
        : syncedTime
          ? t('更新于 {time}', { time: syncedTime })
          : t('加载中…')
  const diffFields = pendingUpdate && row ? getTaskUpdateFields(row, pendingUpdate.task, queue, pendingUpdate.queue) : []

  return <dialog ref={dialog} className="ib-detail task-panel" aria-label={target ? t('任务详情') : t('新建任务')} onCancel={close}>
    <header className="task-panel-header">
      <div className="task-panel-title">
        <strong>{target ? t('任务详情') + ' #' + target : t('新建任务')}</strong>
        {hasDetail && row && <span className="proj-badge">v{row.version}</span>}
      </div>
      <div className="task-panel-head-actions">
        {hasDetail && <button type="button" className="btn btn-sm" aria-label={t('刷新')} disabled={busy}
          onClick={() => void runRefresh('manual')}>
          <RefreshCw size={14} className={syncing ? 'task-spin' : undefined} />
          <span>{syncing ? t('刷新中…') : t('刷新')}</span>
        </button>}
        <button type="button" className="btn btn-ghost" aria-label={t('关闭')} onClick={close}><X size={16} /></button>
      </div>
    </header>
    {hasDetail && (row || syncIsStale) && <div className={'task-sync-bar' + (syncIsStale ? ' is-stale' : '')} role={syncIsStale ? 'alert' : 'status'}>
      <span className="task-sync-meta">
        <span>{syncLabel}</span>
        {autoPollEnabled && !syncIsStale && <span className="task-sync-pill">{t('每 {s} 秒自动同步', { s: TASK_DETAIL_POLL_MS / 1000 })}</span>}
      </span>
      {syncIsStale && row && <button type="button" className="btn btn-sm" disabled={syncing || busy}
        onClick={() => void runRefresh('manual')}>{t('重试')}</button>}
    </div>}
    {pendingUpdate && row && <div className="task-update-banner" role="alert">
      <div className="task-update-head">
        <span>{t('服务端已更新至 v{next}（当前显示 v{current}），本地草稿已保留。', { next: pendingUpdate.task.version, current: row.version })}</span>
        <div className="ib-actions">
          <button type="button" className="btn btn-sm" onClick={() => setInspectOpen(v => !v)}>
            {inspectOpen ? t('收起对比') : t('检查更新')}
          </button>
          <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={applyPendingUpdate}>
            {t('应用更新')}
          </button>
        </div>
      </div>
      {inspectOpen && <dl className="task-update-diff">
        <div><dt>{t('当前版本')} → {t('最新版本')}</dt><dd>v{row.version} → v{pendingUpdate.task.version}</dd></div>
        {diffFields.map(field => renderDiffRow(field, row, pendingUpdate.task, queue, pendingUpdate.queue))}
      </dl>}
    </div>}
    {error && <div className="task-warning" role="alert">{error}
      {retry.current ? <button type="button" className="btn btn-sm" disabled={busy} onClick={() => send(retry.current!.path,retry.current!.init)}>{t('用原键重试')}</button> :
        hasDetail && <button type="button" className="btn btn-sm" disabled={syncing} onClick={() => void runRefresh('recover')}>{t('刷新记录')}</button>}</div>}
    <fieldset disabled={busy || stale || !!pendingUpdate || !!retry.current}>
      {!target ? <Editor save={save}/> : row ? <Details row={row} queue={queue} queueError={queueError} editorResetSeq={editorResetSeq}
        onDraftChange={handleDraftChange} save={save} refresh={() => { void runRefresh('manual'); changed() }} open={open} openNote={openNote}/> : !error && <Spinner/>}
    </fieldset>
  </dialog>
}

const defaults = { projectId: '', blocked: '', q: '', assignee: '', priority: '', status: '', execution: '' }
const fixedStatus = (view: string) => ['todo','doing','in_review','done'].includes(view) ? view : ''
const validViews = new Set(['today', 'overdue', 'todo', 'doing', 'in_review', 'done', 'all'])
const validExecutions = new Set<string>(taskExecutionStates)

function readTaskSearch() {
  try {
    const sp = new URLSearchParams(window.location.search)
    const v = sp.get('view') ?? ''
    const e = sp.get('execution') ?? ''
    return {
      view: validViews.has(v) ? v : undefined,
      execution: validExecutions.has(e) ? e : undefined,
    }
  } catch {
    return { view: undefined, execution: undefined }
  }
}

function executionBannerText(execution: string) {
  switch (execution) {
    case 'running': return t('当前仅显示：有效租约执行中（排除过期、未知与人工任务）')
    case 'recovery': return t('当前仅显示：待恢复 / 需确认（租约失效、结果未知或交付阻塞，未计入「执行中」）')
    case 'queued': return t('当前仅显示：待领取（等待 Agent 领取的队列任务）')
    case 'manual': return t('当前仅显示：人工处理中（无有效队列租约的进行中任务）')
    default: return ''
  }
}

export default function TasksPage({ target, openNote, initialView, initialExecution, initialSavedView, onClearInitialSavedView, clearTarget }: Props) {
  const [selected, select] = useState(target)
  const [view, setView] = useState(() => {
    if (initialExecution) return 'all'
    if (initialView) return initialView
    const url = readTaskSearch()
    return url.execution ? 'all' : (url.view ?? 'all')
  })
  const [editView, setEditView] = useState<SavedViewDto | null>(null)
  const { savedView, setSavedView, syncView, revision, createdId, refreshView } = useSavedView()
  useEffect(() => {
    if (initialSavedView) {
      setSavedView(initialSavedView)
      onClearInitialSavedView?.()
    }
  }, [initialSavedView, onClearInitialSavedView])
  useEffect(() => { if (target !== undefined) select(target) }, [target])
  const [filters, setFilters] = useState(() => ({
    ...defaults,
    execution: initialExecution ?? (initialView ? '' : (readTaskSearch().execution ?? '')),
  }))
  useEffect(() => {
    if (initialExecution) {
      setView('all')
      setFilters(prev => ({ ...prev, status: '', execution: initialExecution }))
    } else if (initialView) {
      setView(initialView)
      setFilters(prev => ({ ...prev, execution: '' }))
    }
  }, [initialView, initialExecution])
  useEffect(() => {
    const tasksPath = pathForPage('tasks', BASE)
    if (window.location.pathname !== tasksPath) return
    const sp = new URLSearchParams()
    if (filters.execution) sp.set('execution', filters.execution)
    else if (view && view !== 'all') sp.set('view', view)
    const qs = sp.toString()
    const nextUrl = tasksPath + (qs ? '?' + qs : '')
    if (window.location.pathname + window.location.search !== nextUrl) {
      window.history.replaceState(null, '', nextUrl)
    }
  }, [view, filters.execution])
  const { agents, failed: agentsFailed } = useAssignees(false)
  const params = new URLSearchParams(taskQuery(view))
  for (const [key,value] of Object.entries(filters)) if (value.trim()) params.set(key, value.trim())
  const query = params.toString()
  const [page, setPage] = useState<Page<Task> & { total: number }>()
  const [failed, fail] = useState(false)
  const [epoch, refresh] = useState(0)
  const serial = useRef(0)
  async function load(cursor?: string) {
    const n = ++serial.current
    fail(false)
    try {
      const result = await request<Page<Task> & { total: number }>('/tasks?' + query + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''))
      if (n === serial.current) setPage(old => cursor && old ? { ...result, items: old.items.concat(result.items) } : result)
    } catch { if (n === serial.current) fail(true) }
  }
  useLayoutEffect(() => {
    setPage(undefined)
    fail(false)
    const timer = setTimeout(() => void load(), filters.q.trim() ? 180 : 0)
    return () => { clearTimeout(timer); serial.current += 1 }
  }, [query,epoch])
  function chooseView(key: string) {
    setView(key)
    const compatible = !fixedStatus(key) && (key === 'all' || !['done','cancelled'].includes(filters.status))
    setFilters({ ...filters, status: compatible ? filters.status : '', execution: '' })
  }
  function changeStatus(status: string) {
    if (fixedStatus(view) || status === 'done' || status === 'cancelled') setView('all')
    setFilters({ ...filters, status })
  }
  function changeExecution(execution: string) {
    if (execution) setView('all')
    setFilters({ ...filters, execution, ...(execution ? { status: '' } : {}) })
  }
  return <div className="page page-wide ib-page tasks-page">
    <SavedViewsBar
      resourceKind="task"
      activeView={savedView}
      onSelectView={setSavedView}
      externalEditView={editView}
      onClearExternalEdit={() => setEditView(null)}
      onChanged={refreshView}
      getCurrentSort={() => view === 'today' || view === 'overdue' || view === 'todo' || filters.status === 'todo'
        ? 'queue' : 'newest'}
      getCurrentFilter={(): TaskViewFilter => {
        const f: TaskViewFilter = {}
        const st = fixedStatus(view) || filters.status
        if (st) f.statuses = [st as NonNullable<TaskViewFilter['statuses']>[number]]
        if (filters.projectId) f.projectId = Number(filters.projectId)
        if (filters.blocked) f.blocked = true
        if (filters.priority) f.priorities = [filters.priority as NonNullable<TaskViewFilter['priorities']>[number]]
        if (filters.assignee === 'owner') f.assignee = { kind: 'owner' }
        else if (filters.assignee) f.assignee = { kind: 'agent', id: Number(filters.assignee) }
        if (view === 'today' || view === 'overdue') { f.dueMode = 'relative'; f.duePreset = view }
        if (filters.q.trim()) f.q = filters.q.trim()
        return f
      }}
    />
    <div className="task-toolbar"><div className="ib-actions">
      {!savedView && Object.entries(views()).map(([key,label]) => <button key={key} className="btn btn-sm" aria-pressed={!filters.execution && key === view}
        onClick={() => chooseView(key)}>{label}</button>)}
    </div><button className="btn btn-primary" onClick={() => select(0)}><Plus size={16}/>{t('新建任务')}</button></div>
    {savedView ? (
      <ViewResultsPanel
        view={savedView}
        onViewUpdated={syncView}
        revision={revision}
        createdId={createdId}
        onEdit={() => setEditView(savedView)}
        onOpenItem={(item) => select(Number(item.id))}
      />
    ) : <>
    <div className="task-filters">
      <input className="input" type="search" maxLength={200} aria-label={t('搜索标题或说明')} placeholder={t('搜索标题或说明')}
        value={filters.q} onChange={e => setFilters({ ...filters, q: e.target.value })} />
      <ProjectFilter value={filters.projectId} change={projectId => setFilters({ ...filters, projectId })} />
      <select className="input" aria-label={t('负责人')} value={filters.assignee}
        onChange={e => setFilters({ ...filters, assignee: e.target.value })}>
        <option value="">{t('全部负责人')}</option><option value="owner">{t('自己')}</option>
        {agents.map(a => <option key={a.id} value={a.id}>{a.name} #{a.id}</option>)}
      </select>
      <select className="input" aria-label={t('状态')} value={fixedStatus(view) || filters.status}
        onChange={e => changeStatus(e.target.value)}>
        <option value="">{t('全部状态')}</option>
        {Object.entries(taskStatuses()).map(([k,v]) => <option key={k} value={k}>{v}</option>)}
      </select>
      <select className="input" aria-label={t('执行阶段')} value={filters.execution}
        onChange={e => changeExecution(e.target.value)}>
        <option value="">{t('全部执行阶段')}</option>
        {taskExecutionStates.map(k => <option key={k} value={k}>{executionStateLabel(k)}</option>)}
      </select>
      <select className="input" aria-label={t('优先级')} value={filters.priority}
        onChange={e => setFilters({ ...filters, priority: e.target.value })}>
        <option value="">{t('全部优先级')}</option>
        {Object.entries(priority()).map(([k,v]) => <option key={k} value={k}>{v}</option>)}
      </select>
      <button className="btn" onClick={() => { setView('all'); setFilters(defaults) }}>{t('清空筛选')}</button>
    </div>
    {filters.execution && <div className={'task-execution-banner' + (filters.execution === 'recovery' ? ' is-danger' : '')} role="status">
      <span>{executionBannerText(filters.execution)}</span>
      <button type="button" className="btn btn-sm" onClick={() => changeExecution('')}>{t('清除阶段筛选')}</button>
    </div>}
    <label className="task-queue-check"><input type="checkbox" checked={!!filters.blocked}
      onChange={e => setFilters({ ...filters, blocked: e.target.checked ? 'true' : '' })} />{t('仅受阻任务')}</label>
    {agentsFailed && <div role="alert">{t('负责人列表加载失败')}</div>}
    {page && <span className="ib-meta" role="status">{t('共 {n} 项任务', { n: page.total })}</span>}
    {failed ? <button className="btn" onClick={() => load()}>{t('加载失败，重试')}</button> : !page ? <Spinner/> :
      !page.items.length ? <div className="empty"><ListChecks size={24}/>{t('此视图暂无任务')}</div> :
      <div className="ib-list">{page.items.map(item => {
        const badge = taskExecutionBadge(item)
        return <button key={item.id} className="ib-row" onClick={() => select(item.id)}>
          <span><strong>#{item.id} · {item.title}</strong><span className="ib-meta">
            <span className="ib-source">{state(item.status)}</span>{assignee(item)}
            <span className={item.priority === 'high' ? 'ib-high' : ''}>{priority()[item.priority]}</span>
            {item.projectName && <span>#{item.projectId} · {item.projectName}</span>}
            {item.blocked && <span className="ib-high">{t('受阻')}</span>}
            {badge && <span className={badge.tone === 'danger' ? 'ib-high' : badge.tone === 'neutral' ? 'task-queue-badge is-neutral' : 'task-queue-badge'}>{badge.label}</span>}
            {badge?.details.map(d => <span key={d} className="ib-high">{d}</span>)}
            <span className={item.overdue ? 'ib-high' : ''}>{item.overdue && t('逾期')} {deadline(item)}</span>
          </span></span><ChevronRight size={16}/></button>
      })}</div>}
    {page?.nextCursor && <button className="btn" onClick={() => load(page.nextCursor!)}>{t('加载更多')}</button>}
    </>}
    {selected !== undefined && <Panel key={selected} target={selected} open={select} openNote={openNote}
      onCreated={savedView ? id => { refresh(n => n + 1); refreshView(id) } : undefined}
      changed={() => { refresh(n => n + 1); refreshView() }}
      close={() => { select(undefined); clearTarget?.() }} />}
  </div>
}
