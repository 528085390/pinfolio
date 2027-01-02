import { useCallback, useEffect, useRef, useState } from 'react'
import { Activity, AlertTriangle, RefreshCw } from 'lucide-react'
import { normalizeDatabaseEngine } from '../../../shared/system'
import { api, type SystemJob, type SystemStatus } from '../../lib/api'
import { Button, Spinner } from '../../components/ui'
import { t } from '../../lib/i18n'

function formatUptime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '—'
  const d = Math.floor(sec / 86400)
  const h = Math.floor((sec % 86400) / 3600)
  const m = Math.floor((sec % 3600) / 60)
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h ${m}m`
  if (m > 0) return `${m}m`
  return `${Math.floor(sec)}s`
}

function formatTime(iso: string | null): string {
  if (!iso) return '—'
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return iso
  return new Date(ts).toLocaleString()
}

function jobStatusLabel(status: SystemJob['status']): string {
  if (status === 'running') return t('运行中')
  if (status === 'succeeded') return t('已成功')
  if (status === 'failed') return t('失败')
  return t('空闲')
}

export function useSystemStatus() {
  const [status, setStatus] = useState<SystemStatus | null>(null)
  const [jobs, setJobs] = useState<SystemJob[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const seqRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)

  const refresh = useCallback(async () => {
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    const seq = ++seqRef.current
    setLoading(true)
    setError(null)
    try {
      const [nextStatus, nextJobs] = await Promise.all([
        api.system.status(controller.signal),
        api.system.jobs(controller.signal),
      ])
      if (seq !== seqRef.current) return
      setStatus(nextStatus)
      setJobs(nextJobs.jobs ?? [])
    } catch (err) {
      if (controller.signal.aborted || seq !== seqRef.current) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (seq === seqRef.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
    return () => {
      seqRef.current += 1
      abortRef.current?.abort()
    }
  }, [refresh])

  return { status, jobs, loading, error, refresh }
}

export type SystemStatusState = ReturnType<typeof useSystemStatus>

export function SystemStatusCard({ state }: { state: SystemStatusState }) {
  const { status, jobs, loading, error, refresh } = state
  const dbEngine = status ? normalizeDatabaseEngine(status.database) : null

  const hasAlert = (status?.alerts.length ?? 0) > 0
  const hasFailed = (status?.jobSummary.failed ?? 0) > 0

  return (
    <div className="card sec-card set-card">
      <div className="set-card-head">
        <div className="section-title" style={{ margin: 0 }}>
          <Activity size={14} /> {t('系统运行状态')}
        </div>
        {status ? (
          <span className={`set-count-pill ${hasAlert || hasFailed ? 'is-bad' : 'is-ok'}`}>
            {hasAlert || hasFailed ? t('存在告警') : t('运行正常')}
          </span>
        ) : null}
        <Button size="sm" variant="ghost" onClick={() => void refresh()} disabled={loading}>
          {loading ? <Spinner /> : <RefreshCw size={13} />} {t('刷新')}
        </Button>
      </div>

      {error ? (
        <div className="alert set-sys-alert">{t('读取系统状态失败：{msg}', { msg: error })}</div>
      ) : null}

      {status && status.alerts.length > 0 ? (
        <div className="set-sys-alerts" role="alert">
          {status.alerts.map((a, i) => (
            <div key={`${a.code}-${a.target ?? i}`} className={`set-sys-alert-item is-${a.level}`}>
              <AlertTriangle size={13} />
              <span>{a.message}</span>
            </div>
          ))}
        </div>
      ) : null}

      {status ? (
        <>
          <div className="set-sys-grid">
            <div className="set-sys-kv">
              <span className="set-sys-k">{t('版本')}</span>
              <span className="set-sys-v mono">v{status.version}</span>
            </div>
            <div className="set-sys-kv">
              <span className="set-sys-k">{t('构建提交')}</span>
              <span className="set-sys-v mono">{status.commit}</span>
            </div>
            <div className="set-sys-kv">
              <span className="set-sys-k">{t('数据库引擎')}</span>
              <span className="set-sys-v mono" data-testid="system-status-database">
                {dbEngine === 'unknown' ? t('未知') : dbEngine}
              </span>
            </div>
            <div className="set-sys-kv">
              <span className="set-sys-k">{t('Schema 版本')}</span>
              <span className="set-sys-v mono">{status.schemaVersion ?? '—'}</span>
            </div>
            <div className="set-sys-kv">
              <span className="set-sys-k">{t('运行时长')}</span>
              <span className="set-sys-v mono">{formatUptime(status.uptimeSec)}</span>
            </div>
            <div className="set-sys-kv">
              <span className="set-sys-k">{t('Node 版本')}</span>
              <span className="set-sys-v mono">{status.nodeVersion}</span>
            </div>
            {status.pool ? (
              <div className="set-sys-kv">
                <span className="set-sys-k">{t('连接池')}</span>
                <span className="set-sys-v mono">
                  {t('总 {total} / 空闲 {idle} / 等待 {wait}', {
                    total: status.pool.totalCount,
                    idle: status.pool.idleCount,
                    wait: status.pool.waitingCount,
                  })}
                </span>
              </div>
            ) : null}
            <div className="set-sys-kv">
              <span className="set-sys-k">{t('最近备份')}</span>
              <span className="set-sys-v mono">
                {status.lastBackup?.at
                  ? formatTime(status.lastBackup.at)
                  : t('暂无')}
              </span>
            </div>
          </div>

          <div className="set-zone">
            <div className="set-zone-head">
              <span className="set-pref-label" style={{ minWidth: 0 }}>{t('后台任务')}</span>
              <span className="set-count-pill">{t('{n} 个任务', { n: jobs.length })}</span>
            </div>
            {jobs.length === 0 ? (
              <div className="set-empty-inline" style={{ marginBottom: 0 }}>
                {t('当前没有已登记的后台任务。')}
              </div>
            ) : (
              <div className="set-sys-table-wrap">
                <table className="set-sys-table">
                  <thead>
                    <tr>
                      <th>{t('任务名')}</th>
                      <th>{t('状态')}</th>
                      <th>{t('最近成功')}</th>
                      <th>{t('耗时')}</th>
                      <th>{t('连续失败')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {jobs.map((job) => (
                      <tr key={job.name}>
                        <td className="mono">
                          {job.name}
                          {job.lastError ? (
                            <div className="set-sys-err">{job.lastError}</div>
                          ) : null}
                        </td>
                        <td>
                          <span className={`set-sys-pill is-${job.status}`}>
                            {jobStatusLabel(job.status)}
                          </span>
                        </td>
                        <td className="mono">{formatTime(job.lastSuccessAt)}</td>
                        <td className="mono">
                          {job.lastDurationMs !== null ? `${job.lastDurationMs}ms` : '—'}
                        </td>
                        <td className={`mono ${job.consecutiveFailures >= 3 ? 'is-bad' : ''}`}>
                          {job.consecutiveFailures}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      ) : loading ? (
        <div className="empty" style={{ padding: '18px 0' }}><Spinner /></div>
      ) : null}
    </div>
  )
}
