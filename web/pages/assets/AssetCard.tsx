import { AlertCircle, ExternalLink } from 'lucide-react'
import type { Asset, FieldDef } from '../../lib/api'
import { cx } from '../../lib/cx'
import { KIND_META, STATUS_META, expiry, money } from '../../lib/format'
import { TagChip } from '../../components/ui'
import { KindIcon } from '../../components/KindIcon'
import { cardMeta } from './meta'
import { t } from '../../lib/i18n'

/** 卡片视图的一件资产。e2e 依赖 .asset-card / .asset-name / .asset-icon */
export function AssetCard({ asset, fields, onClick }: { asset: Asset; fields: FieldDef[]; onClick: () => void }) {
  const ex = asset.status === 'retired' ? null : expiry(asset.expiresAt)
  const meta = cardMeta(asset, fields)
  const isExpired = ex !== null && ex.days < 0
  const isExpiring = ex !== null && ex.days >= 0 && ex.days <= 30
  const isRetired = asset.status === 'retired'

  return (
    <div
      className={cx(
        'asset-card is-compact',
        isExpired && 'is-expired',
        isExpiring && 'is-expiring',
        isRetired && 'is-retired',
      )}
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); onClick() } }}
    >
      <div className="asset-card-head">
        <div className="asset-icon"><KindIcon kind={asset.kind} /></div>
        <div className="grow">
          <div className="asset-name">{asset.name}</div>
          <div className="asset-sub">
            {KIND_META[asset.kind]?.label || asset.kind}
            {asset.price !== null ? ' · ' + money(asset.price, asset.currency) : ''}
            {asset.noteCount > 0 ? ' · ' + t('{n} 条便签', { n: asset.noteCount }) : ''}
          </div>
        </div>
        <span className={cx('status-pill', asset.status === 'active' && 'is-up', asset.status === 'lost' && 'is-down', asset.status === 'idle' && 'is-warn')} title={STATUS_META[asset.status]?.label}>
          <span className="status-dot" style={{ background: STATUS_META[asset.status]?.color }} />
          {STATUS_META[asset.status]?.label}
        </span>
      </div>

      {meta.length > 0 ? (
        <div className="asset-meta">
          {meta.slice(0, 3).map((m) => (
            <div className="asset-meta-row" key={m.k}>
              <span className="asset-meta-key">{m.k}</span>
              <span className="asset-meta-val" title={m.v}>{m.v}</span>
            </div>
          ))}
        </div>
      ) : null}

      <div className="asset-foot">
        {ex ? (
          <span className={cx('expiry-pill', ex.tone === 'bad' ? 'is-bad' : ex.tone === 'warn' ? 'is-warn' : 'is-ok')}>
            <AlertCircle size={11} />
            {ex.text}
          </span>
        ) : null}
        {asset.tags.map((tg) => <TagChip key={tg.id} name={'#' + tg.name} color={tg.color} />)}
        {asset.url ? (
          <a className="asset-link" href={asset.url} target="_blank" rel="noreferrer" title={asset.url}
            onClick={(e) => e.stopPropagation()}>
            {t('打开')} <ExternalLink size={11} />
          </a>
        ) : null}
      </div>
    </div>
  )
}
