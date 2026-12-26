import { Plus, Search, RefreshCw, LayoutGrid, List, X } from 'lucide-react'
import type { MonitorGroup } from '../../lib/api'
import { cx } from '../../lib/cx'
import { relativeTime } from '../../lib/format'
import { shortGroup } from '../../lib/monitors'
import { Button } from '../../components/ui'
import { t } from '../../lib/i18n'

export type StatusCounts = {
  up: number
  down: number
  pending: number
  paused: number
}

export type MonitorFiltersProps = {
  groups: MonitorGroup[]
  group: number | ''
  onGroup: (v: number | '') => void
  allCount: number
  status: string
  onStatus: (v: string) => void
  statusCounts: StatusCounts
  searchInput: string
  onSearchInput: (v: string) => void
  auto: boolean
  onToggleAuto: () => void
  view: 'grid' | 'table'
  onView: (v: 'grid' | 'table') => void
  loading: boolean
  onCreate: () => void
  onRefresh: () => void
  updatedAt?: string
}

/** 分组 chips + 状态快捷筛选 chips + 搜索（支持一键/Esc 清空）+ 自动刷新 + 视图切换 + 手动刷新 */
export function MonitorFilters({
  groups, group, onGroup, allCount, status, onStatus, statusCounts, searchInput, onSearchInput,
  auto, onToggleAuto, view, onView, loading, onCreate, onRefresh, updatedAt,
}: MonitorFiltersProps) {
  const statusItems: Array<{ key: string; label: string; count: number; dot: string; show?: boolean }> = [
    { key: 'up', label: t('正常'), count: statusCounts.up, dot: 'is-up', show: true },
    { key: 'down', label: t('异常'), count: statusCounts.down, dot: 'is-down', show: true },
    { key: 'pending', label: t('待定'), count: statusCounts.pending, dot: 'is-warn', show: statusCounts.pending > 0 || status === 'pending' },
    { key: 'paused', label: t('已暂停'), count: statusCounts.paused, dot: 'is-muted', show: statusCounts.paused > 0 || status === 'paused' },
  ]

  return (
    <div className="filters" style={{ marginTop: 16 }}>
      <button type="button" className={cx('chip', group === '' && 'active')} aria-pressed={group === ''} onClick={() => onGroup('')}>
        {t('全部')}<span className="chip-count">{allCount}</span>
      </button>
      {groups.map((g) => (
        <button
          key={g.id}
          type="button"
          className={cx('chip', group === g.id && 'active')}
          aria-pressed={group === g.id}
          onClick={() => onGroup(group === g.id ? '' : g.id)}
          title={g.name}
        >
          {shortGroup(g.name)}
          <span className="chip-count">{g.monitors.length}</span>
        </button>
      ))}
      <div style={{ width: 1, height: 18, background: 'var(--line)', margin: '0 2px' }} />
      {statusItems.filter((it) => it.show).map((it) => (
        <button
          key={it.key}
          type="button"
          className={cx('chip', status === it.key && 'active')}
          aria-pressed={status === it.key}
          onClick={() => onStatus(status === it.key ? '' : it.key)}
        >
          <span className={cx('chip-dot', it.dot)} />
          {it.label}
          <span className="chip-count">{it.count}</span>
        </button>
      ))}
      <div className="grow" />
      <div className="search-field">
        <span className="search-field-icon"><Search size={13} /></span>
        <input
          className="input input-sm"
          placeholder={t('搜索观测项')}
          value={searchInput}
          onChange={(e) => onSearchInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && searchInput) {
              e.preventDefault()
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
      <button type="button" className={cx('chip', auto && 'active')} aria-pressed={auto} onClick={onToggleAuto} title={t('每 30 秒自动刷新')}>
        <span className="live-dot" />
        {t('自动刷新')}
      </button>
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
      <Button variant="ghost" size="sm" icon onClick={onRefresh} title={t('立即刷新')} aria-label={t('立即刷新')}>
        <RefreshCw size={14} className={loading ? 'spin' : undefined} />
      </Button>
      <Button variant="primary" size="sm" onClick={onCreate}><Plus size={14} />{t('新建')}</Button>
      {updatedAt ? <span className="monitor-updated">{relativeTime(updatedAt)}</span> : null}
    </div>
  )
}
