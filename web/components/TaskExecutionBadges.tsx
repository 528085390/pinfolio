import { t } from '../lib/i18n'
import { taskExecutionBadge, workStateLabel } from '../lib/workflow'

export function TaskExecutionBadges({ task }: { task: Parameters<typeof taskExecutionBadge>[0] }) {
  const badge = taskExecutionBadge(task)
  if (!badge) return null
  const last = task.executionHint?.lastWorkStatus
  return <>
    <span className={'proj-badge' + (badge.tone === 'danger' ? ' proj-badge-high' : badge.tone === 'accent' ? ' proj-badge-ok' : '')}>
      {badge.label}
    </span>
    {badge.details.map(detail => <span key={detail} className="ib-high">
      {last && detail === workStateLabel(last) ? t('最后外部状态 · {status}', { status: detail }) : detail}
    </span>)}
  </>
}
