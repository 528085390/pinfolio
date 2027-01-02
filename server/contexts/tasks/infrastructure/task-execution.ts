import { decodeTrace } from '../../queue/domain/work-trace.js'
import { classifyTaskExecution, workErrorCode, type TaskExecutionHint } from '../../../../shared/kettu.js'

const iso = (v: unknown) => new Date(v as string).toISOString()

// 每个任务最多一条活跃尝试。历史尝试仅用于提示，不参与当前执行阶段判定。
export const activeAttemptJoin = `LEFT JOIN queue_attempts active_qa
    ON active_qa.task_id = tasks.id AND active_qa.state IN ('leased','running')`
export const attemptJoins = `${activeAttemptJoin}
  LEFT JOIN queue_attempts latest_qa
    ON latest_qa.id = (
      SELECT qa2.id FROM queue_attempts qa2
      WHERE qa2.task_id = tasks.id
      ORDER BY qa2.attempt_no DESC, qa2.id DESC
      LIMIT 1
    )`
export const activeAttemptColumns = `active_qa.id AS active_attempt_id,
  active_qa.state AS active_attempt_state,
  active_qa.lease_until AS active_lease_until,
  active_qa.last_heartbeat AS active_last_heartbeat,
  active_qa.progress_summary AS active_progress_summary,
  active_qa.failure_code AS active_failure_code`
export const attemptColumns = `${activeAttemptColumns},
  latest_qa.state AS latest_attempt_state,
  latest_qa.lease_until AS latest_lease_until,
  latest_qa.last_heartbeat AS latest_last_heartbeat,
  latest_qa.progress_summary AS latest_progress_summary,
  latest_qa.failure_code AS latest_failure_code`

export function presentExecution(row: Record<string, unknown>, nowMs: number, includeHint = false) {
  const queueState = String(row.queue_state ?? 'idle')
  const hasActiveAttempt = row.active_attempt_id != null
  const activeTrace = hasActiveAttempt ? decodeTrace(String(row.active_progress_summary ?? '')) : null
  const activeAttempt = hasActiveAttempt ? {
    state: String(row.active_attempt_state),
    leaseUntil: row.active_lease_until ? iso(row.active_lease_until) : null,
    lastHeartbeat: row.active_last_heartbeat ? iso(row.active_last_heartbeat) : null,
    kettu: activeTrace,
  } : null
  const execution = classifyTaskExecution({ status: String(row.status), queueState }, activeAttempt, nowMs)
  let executionHint: TaskExecutionHint | undefined
  if (includeHint && (hasActiveAttempt || execution.executionState === 'recovery')) {
    const useLatest = !hasActiveAttempt && row.latest_attempt_state != null
    const trace = hasActiveAttempt
      ? activeTrace
      : (useLatest ? decodeTrace(String(row.latest_progress_summary ?? '')) : null)
    const leaseUntilRaw = hasActiveAttempt ? row.active_lease_until : (useLatest ? row.latest_lease_until : null)
    const failureRaw = hasActiveAttempt ? row.active_failure_code : (useLatest ? row.latest_failure_code : null)
    const failureCode = workErrorCode(failureRaw) ? failureRaw : null
    const attemptStateRaw = hasActiveAttempt ? row.active_attempt_state : (useLatest ? row.latest_attempt_state : null)
    if (leaseUntilRaw != null || attemptStateRaw != null || failureCode != null || trace) {
      executionHint = {
        leaseUntil: leaseUntilRaw ? iso(leaseUntilRaw) : null,
        attemptState: attemptStateRaw == null ? null : String(attemptStateRaw),
        failureCode,
        deliveryStage: trace?.deliveryStage ?? null,
        deliveryError: trace?.deliveryError ?? null,
        lastWorkStatus: trace?.status ?? null,
      }
    }
  }
  return { ...execution, ...(executionHint ? { executionHint } : {}) }
}
