import { t } from './i18n'
import type { TaskExecutionHint, WorkState } from '../../shared/kettu'

export const taskQuery = (view: string) => view === 'todo' || view === 'doing' ? 'status=' + view : 'view=' + view
export const taskPriorities = (): Record<string,string> => ({ normal: t('普通优先级'), high: t('高优先级'), low: t('低优先级') })

export const workStateLabel = (status: WorkState) => {
  switch (status) {
    case 'accepted': return t('已接单')
    case 'received': return t('已收到请求')
    case 'queued': return t('等待 Bot 接收')
    case 'running': return t('执行中')
    case 'waiting_user': return t('等待授权')
    case 'approval_timeout': return t('授权超时')
    case 'delivered': return t('已交付回复')
    case 'completed': return t('已完成执行')
    case 'failed': return t('执行失败')
    case 'cancelled': return t('已取消')
    case 'expired': return t('已过期')
  }
}

export const executionStateLabel = (key: string) => (({
  running: t('有效租约执行中'),
  recovery: t('待恢复 / 需确认'),
  queued: t('待领取'),
  manual: t('人工处理中'),
  awaiting_review: t('待我验收'),
} as Record<string, string>)[key] ?? key)

export type TaskExecutionBadge = {
  label: string
  tone: 'accent' | 'danger' | 'neutral'
  details: string[]
}

export function taskExecutionBadge(task: {
  status: string
  queueState?: string
  queueEnabled?: boolean
  executionState?: string
  executionStage?: string | null
  executionHint?: TaskExecutionHint
}): TaskExecutionBadge | null {
  const exec = task.executionState
  const stage = task.executionStage
  const hint = task.executionHint
  if (exec === 'recovery') {
    const details: string[] = []
    if (stage === 'delivery_blocked') {
      if (hint?.deliveryError) details.push(hint.deliveryError)
      if (hint?.lastWorkStatus) details.push(workStateLabel(hint.lastWorkStatus))
      return { label: t('交付阻塞（待对账）'), tone: 'danger', details }
    }
    if (stage === 'delivered_unconfirmed') {
      if (hint?.lastWorkStatus) details.push(workStateLabel(hint.lastWorkStatus))
      return { label: t('暂未确认 / 等待恢复'), tone: 'danger', details }
    }
    if (stage === 'failed') {
      if (hint?.failureCode) details.push(hint.failureCode)
      return { label: t('队列执行失败'), tone: 'danger', details }
    }
    const leaseExpired = hint?.failureCode === 'lease_expired'
      || hint?.attemptState === 'expired'
      || Boolean(hint?.leaseUntil && Date.parse(hint.leaseUntil) <= Date.now())
    if (leaseExpired) details.push(t('租约已过期'))
    if (hint?.lastWorkStatus) details.push(workStateLabel(hint.lastWorkStatus))
    return { label: t('状态未知 / 待恢复'), tone: 'danger', details }
  }
  if (exec === 'running') {
    const details: string[] = []
    if (stage === 'waiting_user') return { label: t('等待授权'), tone: 'accent', details }
    if (stage === 'delivering') return { label: t('回复已收 · 成果校验中'), tone: 'accent', details }
    if (stage === 'claimed') return { label: t('已领取'), tone: 'accent', details }
    return { label: t('执行中'), tone: 'accent', details }
  }
  if (exec === 'queued') {
    return { label: t('待领取'), tone: 'accent', details: [] }
  }
  if (exec === 'manual') {
    return { label: t('人工处理中'), tone: 'neutral', details: [] }
  }
  if (exec === 'awaiting_review' || exec === 'closed' || exec === 'todo') {
    if (task.status === 'in_review' && task.queueState === 'unknown') {
      return { label: t('队列状态未知（待验收）'), tone: 'danger', details: [] }
    }
    return null
  }
  // 兼容未携带 executionState 的旧响应
  const qState = task.queueState && task.queueState !== 'idle' ? task.queueState : undefined
  if (!qState || (qState === 'submitted' && task.status === 'done')) return null
  return {
    label: queueState(qState),
    tone: qState === 'unknown' || qState === 'failed' ? 'danger' : 'accent',
    details: [],
  }
}

export function confirmTaskApproval(resultNote?: { status: string }) {
  return resultNote?.status !== 'unavailable' || window.confirm(t('成果便签不可用，仍然验收？'))
}

export const taskState = (key: string) => (({ todo: t('待办'), doing: t('进行中'), in_review: t('待我验收'), done: t('已完成'),
  cancelled: t('已取消') } as Record<string,string>)[key] ?? key)
export const queueState = (key: string) => (({
  idle: t('未入队'),
  queued: t('待领取'),
  leased: t('已领取'),
  running: t('执行中'),
  unknown: t('执行状态未知 / 待恢复'),
  failed: t('队列执行失败'),
  submitted: t('队列已提交'),
} as Record<string, string>)[key] ?? key)
export const queuePolicy = (key: string) => (({
  manual_only: t('仅手动恢复（默认）'),
  safe_readonly: t('只读安全（可限次自动重领）'),
  idempotent: t('幂等安全（可限次自动重领）'),
} as Record<string, string>)[key] ?? key)
export const attemptState = (key: string) => (({
  leased: t('已领取'),
  running: t('运行中'),
  expired: t('租约已过期'),
  failed: t('已失败'),
  submitted: t('已提交验收'),
  cancelled: t('已取消/收回'),
} as Record<string, string>)[key] ?? key)
export const deliveryStageLabel = (stage: string) => (({
  validating: t('成果校验'),
  note_create: t('创建成果便签'),
  submit: t('提交验收'),
} as Record<string, string>)[stage] ?? stage)
export const derivedWorkStageLabel = (stage: string) => (({
  claimed: t('已领取'),
  running: t('执行中'),
  waiting_user: t('等待授权'),
  delivering: t('回复已收 · 成果校验中'),
  delivered_unconfirmed: t('暂未确认 / 等待恢复'),
  delivery_blocked: t('交付阻塞（待对账）'),
  submitted: t('已提交待验收'),
  failed: t('执行失败'),
  cancelled: t('已取消'),
  unknown: t('状态未知 / 待恢复'),
} as Record<string, string>)[stage] ?? stage)
export const deliveryErrorHint = (code?: string | null): string => {
  switch (code) {
    case 'reply_invalid_json':
    case 'reply_fence_invalid_json':
      return t('Kettu 回复不是合法 JSON 对象（或代码围栏内仍非 JSON）。请核对原回复，不要盲目重派。')
    case 'missing_evidence':
      return t('Kettu 回复缺少非空的 report 或 evidence 字段。请核对原回复后补充或人工处理。')
    case 'incomplete_reply':
      return t('Kettu 回复被截断或不完整。请到 Kettu 检查完整工作记录，勿自动提交。')
    case 'reply_too_long':
      return t('Kettu 回复超出长度上限。请精简后人工处理，不要重复执行原任务。')
    case 'unsafe_content':
      return t('回复触发安全拦截（可能含凭据、本机绝对路径或控制字符）。原回复未入库，请人工脱敏核对。')
    case 'http_403':
      return t('权限被拒绝（HTTP 403）。请检查 Agent 令牌是否具备 notes:write / queue:report 及任务归属。')
    case 'http_409':
      return t('租约版本、纪元或任务状态冲突（HTTP 409）。请先核对队列尝试与任务版本，再决定是否恢复。')
    case 'http_408':
    case 'offline':
    case 'unconfirmed':
      return t('网络或回执暂未确认。请先查原幂等键回执与 Kettu 工作记录，避免重复写入或重派。')
    case 'note_create_failed':
      return t('成果便签创建失败。请检查便签权限与服务状态后重试交付。')
    case 'submit_failed':
      return t('队列提交验收失败。请核对结果便签是否已创建及租约状态。')
    default:
      if (code && /^http_5/.test(code)) {
        return t('服务端异常（HTTP 5xx）。请核对原回执状态，确认未提交后再重试交付。')
      }
      return t('交付阶段受阻。请核对 Kettu 原回复与 Pinfolio 租约，勿盲目重派原任务。')
  }
}
export const taskActivity = (key: string) => (({ create: t('创建任务'), update: t('更新任务'), submit: t('提交验收'),
  approve: t('验收通过'), reject: t('退回修改'), cancel: t('取消任务'), reopen: t('重新开启'),
  add_dependency: t('添加前置'), remove_dependency: t('移除前置'),
  note_add: t('追加进度备注'), note_undo: t('补偿撤销记录'),
  queue_claim: t('队列领取'), queue_fail: t('队列报告失败'), queue_auto_requeue: t('安全策略自动重入队'),
  queue_submit: t('队列交付'), queue_release: t('收回租约'), queue_retry: t('重新入队重试'),
  queue_cancel: t('取消队列尝试'), queue_expired: t('租约过期待恢复') } as Record<string,string>)[key] ?? key)

export function actionLabel(action: string) {
  const labels: Record<string, string> = {
    review_note: t('审阅便签'), update_task: t('更新任务'), link_resource: t('关联资源'),
    flag_risk: t('标记风险'), suggest_followup: t('建议跟进'), advisory: t('一般建议'),
    capabilities: t('查询能力'), search: t('搜索便签'), asset_expiring: t('查询到期资产'),
    monitor_status: t('查询观测状态'), service_list: t('列出服务'), note_create: t('创建便签'),
    note_update: t('更新便签'), note_get: t('读取便签'), attachment_upload: t('上传附件'),
    attachment_download: t('下载附件'), operation: t('查询回执'), denied: t('拒绝访问'),
    inbox_capture: t('收录'), inbox_get: t('读取收件项'), inbox_list: t('列出收件项'),
    task_list: t('列出任务'), task_get: t('读取任务'), project_list: t('列出项目'),
    queue_available: t('列出可领任务'), queue_claim: t('领取任务租约'), queue_attempt_get: t('读取队列尝试'),
    queue_heartbeat: t('租约心跳'), queue_fail: t('报告队列失败'), queue_submit: t('队列提交交付'),
    relation_list: t('关联与被引用'), project_get: t('读取项目'), proposal_create: t('提交建议'), event_list: t('列出事件'),
    event_get: t('读取事件'), event_convert_task: t('转为待办'), event_sub_create: t('创建事件订阅'),
    event_sub_list: t('列出事件订阅'), event_sub_update: t('更新事件订阅'), event_sub_delete: t('删除事件订阅'),
    event_sub_reset: t('重置事件游标'), event_sub_pull: t('拉取事件'), event_sub_ack: t('确认消费进度'),
  }
  if (Object.hasOwn(labels, action)) return labels[action]
  const activity = action.replace(/^task_/, '')
  const label = taskActivity(activity)
  return label === activity ? action : label
}

export function eventSourceLabel(source: string): string {
  return ({
    monitor: t('监控故障'),
    task: t('任务事件'),
    backup: t('备份'),
    asset: t('资产到期'),
    host: t('主机指标'),
  } as Record<string, string>)[source] ?? source
}

export function eventTypes(): Record<string, string> {
  return {
    'monitor.incident.opened': t('观测故障发生'), 'monitor.incident.closed': t('观测故障结束'),
    'task.overdue': t('任务逾期'), 'backup.failed': t('备份失败'),
    'task.queue.claimed': t('任务已领取'), 'task.queue.expired': t('任务租约过期'),
    'task.queue.submitted': t('任务队列已交付'), 'task.queue.failed': t('任务队列执行失败'),
    'asset.expiring': t('资产即将到期'), 'asset.expired': t('资产已到期'),
    'host.metric.alert.opened': t('主机告警触发'), 'host.metric.alert.closed': t('主机告警解除'),
  }
}

// 只识别生产者的固定前缀和结尾，保留用户标题、未知格式和原始审计数据。
export function eventSummary({ type, summary }: { type: string; summary: string }) {
  if (type === 'task.queue.claimed') {
    const m = /^Task #(\d+) claimed \(attempt #(\d+), epoch #?(\d+)\)$/.exec(summary)
    return m ? t('任务 #{taskId} 已领取（第 {attempt} 次尝试，代次 {epoch}）', { taskId: m[1], attempt: m[2], epoch: m[3] }) : summary
  }
  if (type === 'task.queue.submitted') {
    const m = /^Task #(\d+) submitted via queue attempt #(\d+)$/.exec(summary)
    return m ? t('任务 #{taskId} 已通过队列交付（第 {attempt} 次尝试）', { taskId: m[1], attempt: m[2] }) : summary
  }
  if (type === 'task.queue.expired') {
    const m = /^Task #(\d+) lease expired on attempt #(\d+)(?: \((requeued|unknown outcome)\))?$/.exec(summary)
    if (!m) return summary
    if (m[3] === 'requeued') {
      return t('任务 #{taskId} 租约过期（第 {attempt} 次尝试，已重入队）', { taskId: m[1], attempt: m[2] })
    }
    if (m[3] === 'unknown outcome') {
      return t('任务 #{taskId} 租约过期（第 {attempt} 次尝试，结果未知待恢复）', { taskId: m[1], attempt: m[2] })
    }
    return t('任务 #{taskId} 租约过期（第 {attempt} 次尝试）', { taskId: m[1], attempt: m[2] })
  }
  if (type === 'task.queue.failed') {
    const m = /^Task #(\d+) queue attempt #(\d+) failed \(([^)]+)\)$/.exec(summary)
    return m ? t('任务 #{taskId} 队列执行失败（第 {attempt} 次尝试，{code}）', { taskId: m[1], attempt: m[2], code: m[3] }) : summary
  }
  const prefixes: Record<string, RegExp> = {
    'monitor.incident.opened': /^Monitor incident opened: /,
    'monitor.incident.closed': /^Monitor incident closed: /,
    'task.overdue': /^Task overdue: /,
    'backup.failed': /^Backup failed /,
    'asset.expiring': /^Asset expiring in (\d+)d: /,
    'asset.expired': /^Asset expired: /,
    'host.metric.alert.opened': /^Host alert opened: /,
    'host.metric.alert.closed': /^Host alert closed: /,
  }
  if (!Object.hasOwn(prefixes, type)) return summary
  const match = prefixes[type].exec(summary)
  if (!match) return summary
  let text = summary.slice(match[0].length)
  if (type.startsWith('monitor.')) {
    const reasons: Record<string, string> = {
      down: t('不可用'), missing: t('断报'), recovered: t('已恢复正常'), reported: t('恢复上报'),
      maintenance: t('维护中'), paused: t('已暂停'), deleted: t('已删除'),
    }
    text = text.replace(/ \(([a-z]+)\)$/, (raw, code) => Object.hasOwn(reasons, code) ? ' (' + reasons[code] + ')' : raw)
  }
  const label = match[1] ? t('资产将在 {days} 天后到期', { days: match[1] }) : eventTypes()[type]
  return label + ' · ' + text
}
