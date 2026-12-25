import { Plus, Search, LayoutGrid, List, X } from 'lucide-react'
import { cx } from '../../lib/cx'
import { KIND_META, KINDS, STATUS_META } from '../../lib/format'
import { Button } from '../../components/ui'
import { t } from '../../lib/i18n'

const STATUSES = ['active', 'idle', 'retired', 'lost']

export type AssetFiltersProps = {
  kind: string
  onKind: (v: string) => void
  status: string
  onStatus: (v: string) => void
  searchInput: string
  onSearchInput: (v: string) => void
  view: 'grid' | 'table'
  onView: (v: 'grid' | 'table') => void
  onNew: () => void
}

/** 类型 chips + 状态下拉 + 搜索 + 视图切换 + 登记按钮 */
export function AssetFilters({ kind, onKind, status, onStatus, searchInput, onSearchInput, view, onView, onNew }: AssetFiltersProps) {
  return (
    <div className="filters" style={{ marginTop: 16 }}>
      <button type="button" className={cx('chip', !kind && 'active')} aria-pressed={!kind} onClick={() => onKind('')}>{t('全部')}</button>
      {KINDS.map((k) => (
        <button key={k} type="button" className={cx('chip', kind === k && 'active')} aria-pressed={kind === k} onClick={() => onKind(kind === k ? '' : k)}>
          {KIND_META[k].label}
        </button>
      ))}
      <div style={{ width: 1, height: 18, background: 'var(--line)', margin: '0 2px' }} />
      <select className="select input-sm" style={{ width: 112 }} aria-label={t('状态')} value={status} onChange={(e) => onStatus(e.target.value)}>
        <option value="">{t('所有状态')}</option>
        {STATUSES.map((s) => <option key={s} value={s}>{STATUS_META[s].label}</option>)}
      </select>
      <div className="grow" />
      <div className="search-field">
        <span className="search-field-icon"><Search size={13} /></span>
        <input
          className="input input-sm"
          placeholder={t('搜索名称/序列号/备注')}
          value={searchInput}
          onChange={(e) => onSearchInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && searchInput) {
              e.stopPropagation()
              onSearchInput('')
            }
          }}
        />
        {searchInput ? (
          <button
            type="button"
            className="search-field-clear"
            aria-label={t('清空搜索')}
            title={t('清空搜索')}
            onClick={() => onSearchInput('')}
          >
            <X size={13} />
          </button>
        ) : null}
      </div>
      <div className="seg-control" role="group" aria-label={t('切换视图')}>
        <button
          type="button"
          className={cx('seg-btn', view === 'grid' && 'active')}
          aria-pressed={view === 'grid'}
          aria-label={t('卡片视图')}
          title={t('卡片视图')}
          onClick={() => onView('grid')}
        >
          <LayoutGrid size={14} />
        </button>
        <button
          type="button"
          className={cx('seg-btn', view === 'table' && 'active')}
          aria-pressed={view === 'table'}
          aria-label={t('表格视图')}
          title={t('表格视图')}
          onClick={() => onView('table')}
        >
          <List size={14} />
        </button>
      </div>
      <Button variant="primary" size="sm" onClick={onNew}>
        <Plus size={14} /> {t('登记资产')}
      </Button>
    </div>
  )
}
