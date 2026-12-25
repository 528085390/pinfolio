import { AlertTriangle, Clock } from 'lucide-react'
import type { Stats } from '../../lib/api'
import { cx } from '../../lib/cx'
import { t } from '../../lib/i18n'
import type { ExpiryFilter } from './useAssets'

/** 顶部四格（可点击直达筛选）+ 存在过期/临期资产时的高优先级一键定位条 */
export function AssetStats({
  stats,
  status,
  expiryFilter,
  onSelectStatus,
  onSelectExpiry,
}: {
  stats: Stats | null
  status: string
  expiryFilter: ExpiryFilter
  onSelectStatus: (v: string) => void
  onSelectExpiry: (v: ExpiryFilter) => void
}) {
  if (!stats) return null
  const hasUrgent = stats.expired > 0 || stats.expiringSoon > 0

  return (
    <>
      <div className="stat-strip">
        <button
          type="button"
          className={cx('stat is-clickable', !status && !expiryFilter && 'is-active')}
          aria-pressed={!status && !expiryFilter}
          onClick={() => { onSelectStatus(''); onSelectExpiry('') }}
        >
          <div className="stat-label">{t('资产总数')}</div>
          <div className="stat-value">{stats.assets}<small>{t('件')}</small></div>
        </button>

        <button
          type="button"
          className={cx('stat is-clickable', status === 'active' && !expiryFilter && 'is-active')}
          aria-pressed={status === 'active' && !expiryFilter}
          onClick={() => { onSelectExpiry(''); onSelectStatus(status === 'active' ? '' : 'active') }}
        >
          <div className="stat-label">{t('在用')}</div>
          <div className="stat-value">{stats.active}<small>{t('件')}</small></div>
        </button>

        <button
          type="button"
          className={cx(
            'stat is-clickable',
            stats.expiringSoon > 0 && 'is-warn-tone',
            expiryFilter === 'soon' && 'is-active',
          )}
          aria-pressed={expiryFilter === 'soon'}
          onClick={() => {
            if (expiryFilter === 'soon') { onSelectExpiry(''); return }
            if (status === 'retired') onSelectStatus('')
            onSelectExpiry('soon')
          }}
        >
          <div className="stat-label">{t('30 天内到期')}</div>
          <div className="stat-value" style={{ color: stats.expiringSoon ? 'var(--warn)' : undefined }}>
            {stats.expiringSoon}<small>{t('项')}</small>
          </div>
        </button>

        <button
          type="button"
          className={cx(
            'stat is-clickable',
            stats.expired > 0 && 'is-danger-tone',
            expiryFilter === 'expired' && 'is-active',
          )}
          aria-pressed={expiryFilter === 'expired'}
          onClick={() => {
            if (expiryFilter === 'expired') { onSelectExpiry(''); return }
            if (status === 'retired') onSelectStatus('')
            onSelectExpiry('expired')
          }}
        >
          <div className="stat-label">{t('已过期')}</div>
          <div className="stat-value" style={{ color: stats.expired ? 'var(--danger)' : undefined }}>
            {stats.expired}<small>{t('项')}</small>
          </div>
        </button>

        <div className="stat-note">
          {t('到期统计排除退役资产。今日至第 30 天计入即将到期，今日之前计入已过期。')}
        </div>
      </div>

      {hasUrgent ? (
        <div className={cx('expiry-triage', stats.expired > 0 && 'has-expired')} role="region" aria-label={t('到期提醒')}>
          <div className="expiry-triage-lead">
            {stats.expired > 0 ? <AlertTriangle size={15} style={{ color: 'var(--danger)' }} /> : <Clock size={15} style={{ color: 'var(--warn)' }} />}
            <span>
              {stats.expired > 0 && stats.expiringSoon > 0
                ? t('有 {expired} 项已过期、{soon} 项即将到期，建议优先处理', { expired: stats.expired, soon: stats.expiringSoon })
                : stats.expired > 0
                  ? t('有 {expired} 项资产已过期，点右侧一键定位', { expired: stats.expired })
                  : t('有 {soon} 项资产将在 30 天内到期', { soon: stats.expiringSoon })}
            </span>
          </div>
          <div className="expiry-triage-actions">
            {stats.expired > 0 ? (
              <button
                type="button"
                className={cx('triage-pill is-danger', expiryFilter === 'expired' && 'active')}
                aria-pressed={expiryFilter === 'expired'}
                onClick={() => {
                  if (status === 'retired') onSelectStatus('')
                  onSelectExpiry(expiryFilter === 'expired' ? '' : 'expired')
                }}
              >
                {t('仅看已过期 ({n})', { n: stats.expired })}
              </button>
            ) : null}
            {stats.expiringSoon > 0 ? (
              <button
                type="button"
                className={cx('triage-pill is-warn', expiryFilter === 'soon' && 'active')}
                aria-pressed={expiryFilter === 'soon'}
                onClick={() => {
                  if (status === 'retired') onSelectStatus('')
                  onSelectExpiry(expiryFilter === 'soon' ? '' : 'soon')
                }}
              >
                {t('仅看临期 ({n})', { n: stats.expiringSoon })}
              </button>
            ) : null}
            {expiryFilter ? (
              <button type="button" className="triage-pill" onClick={() => onSelectExpiry('')}>
                {t('显示全部')}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </>
  )
}
