import { AlertTriangle, CheckCircle2 } from 'lucide-react'
import type { ReactNode } from 'react'
import type { MonitorSummary } from '../../lib/api'
import { cx } from '../../lib/cx'
import { pct } from './status'
import { t } from '../../lib/i18n'

/** 顶部态势引导条 + 四个可交互统计格（点击直达状态筛选） */
export function MonitorStats({
  summary: s,
  hasMissing,
  status,
  onStatus,
  badge,
}: {
  summary?: MonitorSummary
  hasMissing?: boolean
  status: string
  onStatus: (v: string) => void
  badge?: ReactNode
}) {
  const hasMonitors = !!s && s.total > 0
  const hasIncident = !!s && s.down > 0
  const allHealthy = hasMonitors && !hasMissing && s.up === s.total && !s.paused

  return (
    <>
      {hasIncident || allHealthy ? (
        <div
          className={cx('monitor-posture', hasIncident ? 'is-incident' : 'is-healthy')}
          role="region"
          aria-label={t('观测态势')}
        >
          <div className="monitor-posture-lead">
            {hasIncident ? (
              <>
                <AlertTriangle size={15} style={{ color: 'var(--danger)' }} />
                <span>{t('{n} 项观测异常', { n: s.down })}</span>
                <span className="monitor-posture-sub">{t('正常 {up}/{total}', { up: s.up, total: s.total })}</span>
              </>
            ) : (
              <>
                <CheckCircle2 size={15} style={{ color: 'var(--ok)' }} />
                <span>{t('全部运行正常')}</span>
                <span className="monitor-posture-sub">
                  {t('{up}/{total} 正常', { up: s.up, total: s.total })}
                  {s.uptime24 !== null ? ' · 24h ' + pct(s.uptime24) : ''}
                </span>
              </>
            )}
          </div>

          <div className="monitor-posture-right">
            {hasIncident ? (
              <button
                type="button"
                className={cx('triage-pill is-danger', status === 'down' && 'active')}
                aria-pressed={status === 'down'}
                onClick={() => onStatus(status === 'down' ? '' : 'down')}
              >
                {status === 'down' ? t('显示全部') : t('仅看异常 ({n})', { n: s.down })}
              </button>
            ) : null}
            {badge}
          </div>
        </div>
      ) : badge ? (
        <div style={{ marginBottom: 10 }}>{badge}</div>
      ) : null}

      <div className="stat-strip">
        <button
          type="button"
          className={cx('stat is-clickable', status === '' && 'is-active')}
          aria-pressed={status === ''}
          onClick={() => onStatus('')}
        >
          <div className="stat-label">{t('观测项')}</div>
          <div className="stat-value">
            {s ? t('{n}个', { n: s.total }) : '—'}
            {s && s.paused ? <small>{t('{n} 暂停', { n: s.paused })}</small> : null}
          </div>
        </button>

        <button
          type="button"
          className={cx('stat is-clickable', allHealthy && 'is-ok-tone', status === 'up' && 'is-active')}
          aria-pressed={status === 'up'}
          onClick={() => onStatus(status === 'up' ? '' : 'up')}
        >
          <div className="stat-label">{t('正常')}</div>
          <div className="stat-value" style={{ color: s && s.down === 0 && s.up > 0 ? 'var(--ok)' : undefined }}>
            {s ? t('{n}个', { n: s.up }) : '—'}
          </div>
        </button>

        <button
          type="button"
          className={cx('stat is-clickable', hasIncident && 'is-danger-tone', status === 'down' && 'is-active')}
          aria-pressed={status === 'down'}
          onClick={() => onStatus(status === 'down' ? '' : 'down')}
        >
          <div className="stat-label">{t('异常')}</div>
          <div className="stat-value" style={{ color: hasIncident ? 'var(--danger)' : undefined }}>
            {s ? t('{n}个', { n: s.down }) : '—'}
          </div>
        </button>

        <div className="stat">
          <div className="stat-label">{t('24h 可用率')}</div>
          <div
            className="stat-value"
            style={{
              color: s && s.uptime24 !== null
                ? (s.uptime24 < 0.95 ? 'var(--danger)' : s.uptime24 < 0.99 ? 'var(--warn)' : undefined)
                : undefined,
            }}
          >
            {s ? pct(s.uptime24) : '—'}
          </div>
        </div>
      </div>
    </>
  )
}
