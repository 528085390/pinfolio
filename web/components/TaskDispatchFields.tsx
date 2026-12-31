import { useCallback, useEffect, useState } from 'react'
import { request } from '../lib/api'
import { t } from '../lib/i18n'
import { queuePolicy } from '../lib/workflow'

export type AssignableAgent = {
  id: number
  name: string
  scopes: string[]
  revokedAt: number | null
  expiresAt: number
}

type Page<T> = { items: T[]; nextCursor: string | null }

export const toLocalDateTime = (iso: string) => {
  const value = new Date(iso)
  return new Date(value.getTime() - value.getTimezoneOffset() * 60000).toISOString().slice(0, 23)
}

export function agentCanAutoClaim(agent?: AssignableAgent | null) {
  if (!agent) return false
  return agent.scopes.includes('tasks:read') && agent.scopes.includes('tasks:write') && agent.scopes.includes('queue:claim')
}

export function useAssignees(activeOnly: boolean) {
  const [agents, setAgents] = useState<AssignableAgent[]>([])
  const [failed, setFailed] = useState(false)
  const [loading, setLoading] = useState(true)
  const [epoch, setEpoch] = useState(0)

  const reload = useCallback(() => setEpoch(n => n + 1), [])

  useEffect(() => {
    let active = true
    setLoading(true)
    setFailed(false)
    async function load() {
      const list: AssignableAgent[] = []
      let cursor: string | null = null
      do {
        const page: Page<AssignableAgent> = await request('/auth/agents?limit=50' + (cursor ? '&cursor=' + cursor : ''))
        list.push(...page.items.filter(a => a.scopes.includes('tasks:read') && (!activeOnly || (!a.revokedAt && a.expiresAt > Date.now()))))
        cursor = page.nextCursor
      } while (active && cursor)
      if (active) setAgents(list)
    }
    load()
      .catch(() => { if (active) setFailed(true) })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [activeOnly, epoch])

  return { agents, failed, loading, reload }
}

export function TaskQueuePolicyFields({
  policy,
  onPolicyChange,
  autoRetry,
  onAutoRetryChange,
  leaseTtlS,
  onLeaseTtlSChange,
  maxAttempts,
  onMaxAttemptsChange,
  disabled,
}: {
  policy: string
  onPolicyChange: (next: string) => void
  autoRetry: boolean
  onAutoRetryChange: (next: boolean) => void
  leaseTtlS: number
  onLeaseTtlSChange: (next: number) => void
  maxAttempts: number
  onMaxAttemptsChange: (next: number) => void
  disabled?: boolean
}) {
  const canAutoRetry = policy === 'safe_readonly' || policy === 'idempotent'
  return <div className="task-pair">
    <label>{t('重试策略')}<select className="input" disabled={disabled} value={policy} onChange={e => {
      const next = e.target.value
      onPolicyChange(next)
      if (next === 'manual_only') onAutoRetryChange(false)
    }}>
      <option value="manual_only">{queuePolicy('manual_only')}</option>
      <option value="safe_readonly">{queuePolicy('safe_readonly')}</option>
      <option value="idempotent">{queuePolicy('idempotent')}</option>
    </select></label>
    <label>{t('租约时长（秒）')}<input className="input" name="queueLeaseTtlS" type="number" min={30} max={86400}
      disabled={disabled} value={leaseTtlS}
      onChange={e => onLeaseTtlSChange(Number(e.target.value))} /></label>
    <label>{t('自动重试上限')}<input className="input" name="queueMaxAttempts" type="number" min={1} max={20}
      disabled={disabled} value={maxAttempts}
      onChange={e => onMaxAttemptsChange(Number(e.target.value))} /></label>
    <label className="task-queue-check"><input type="checkbox" disabled={disabled || !canAutoRetry}
      checked={canAutoRetry && autoRetry}
      onChange={e => onAutoRetryChange(e.target.checked)} />
      <span>{t('租约过期后允许有限自动重领')}</span></label>
  </div>
}
