import { Search, RefreshCw, LayoutGrid, List, X } from 'lucide-react'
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
  onRefresh: () => void
  updatedAt?: string
}

/** 分组 chips + 状态快捷筛选 chips + 搜索（支持一键/Esc 清空）+ 自动刷新 + 视图切换 + 手动刷新 */
export function MonitorFilters({
  groups, group, onGroup, allCount, status, onStatus, statusCounts, searchInput, onSearchInput,
  auto, onToggleAuto, view, onView, loading, onRefresh, updatedAt,
}: MonitorFiltersProps) {
  const statusItems: Array<{ key: string; label: string; count: number; show?: boolean }> = [
    { key: 'up', label: t('正常'), count: statusCounts.up, show: true },
    { key: 'down', label: t('异常'), count: statusCounts.down, show: true },
    { key: 'pending', label: t('待定'), count: statusCounts.pending, show: statusCounts.pending > 0 || status === 'pending' },
    { key: 'paused', label: t('已暂停'), count: statusCounts.paused, show: statusCounts.paused > 0 || status === 'paused' },
  ]

  return (
    <div className="filters" style={{ marginTop: 18 }}>
      <button className={cx('chip', group === '' && 'active')} onClick={() => onGroup('')}>
        {t('全部')}<span className="chip-count">{allCount}</span>
      </button>
      {groups.map((g) => (
        <button
          key={g.id}
          className={cx('chip', group === g.id && 'active')}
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
          className={cx('chip', status === it.key && 'active')}
          aria-pressed={status === it.key}
          onClick={() => onStatus(status === it.key ? '' : it.key)}
        >
          {it.label}
          <span className="chip-count">{it.count}</span>
        </button>
      ))}
      <div className="grow" />
      <div style={{ position: 'relative', width: 180 }}>
        <Search size={13} style={{ position: 'absolute', left: 9, top: 9, color: 'var(--muted)' }} />
        <input
          className="input input-sm"
          style={{ paddingLeft: 27, paddingRight: searchInput ? 24 : undefined }}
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
            aria-label={t('清空搜索')}
            onClick={() => onSearchInput('')}
            style={{
              position: 'absolute', right: 6, top: 6,
              border: 0, background: 'transparent', padding: 2,
              color: 'var(--muted)', cursor: 'pointer', display: 'flex',
            }}
          >
            <X size={13} />
          </button>
        ) : null}
      </div>
      <button className={cx('chip', auto && 'active')} onClick={onToggleAuto} title={t('每 30 秒自动刷新')}>
        {t('自动刷新')}
      </button>
      <div className="row" style={{ gap: 2 }}>
        <Button variant={view === 'grid' ? 'default' : 'ghost'} size="sm" icon onClick={() => onView('grid')} title={t('卡片视图')}>
          <LayoutGrid size={14} />
        </Button>
        <Button variant={view === 'table' ? 'default' : 'ghost'} size="sm" icon onClick={() => onView('table')} title={t('表格视图')}>
          <List size={14} />
        </Button>
      </div>
      <Button variant="ghost" size="sm" icon onClick={onRefresh} title={t('立即刷新')}>
        <RefreshCw size={14} className={loading ? 'spin' : undefined} />
      </Button>
      {updatedAt ? <span className="monitor-updated">{relativeTime(updatedAt)}</span> : null}
    </div>
  )
}
