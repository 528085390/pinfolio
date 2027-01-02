import { useMemo, useState } from 'react'
import { Pin, Plus, Search, Archive, CheckCircle2, X, FolderKanban, ListChecks } from 'lucide-react'
import { cx, type NoteScopeFilter, type Tag } from '../../lib/api'
import type { DoneFilter } from './useNotes'
import { localeTag, t } from '../../lib/i18n'
import { searchNoteTags, usedNoteTags } from './tag-filter'

export type FilterBarProps = {
  archivedMode: boolean
  archivedCount: number
  scopeFilter: NoteScopeFilter
  projectOnlyCount: number
  projectOnlyOrphanCount: number
  pinnedOnly: boolean
  tag: string | null
  doneFilter: DoneFilter
  tags: Tag[]
  /** 当前范围（普通/项目资料/全部范围）内每个标签的匹配数；null 表示尚未加载。 */
  scopedTagCounts?: Record<string, number> | null
  searchInput: string
  batchMode: boolean
  onShowAll: () => void
  onSetScopeFilter: (v: NoteScopeFilter) => void
  onToggleDoneFilter: (v: Exclude<DoneFilter, ''>) => void
  onTogglePinned: () => void
  onToggleArchived: () => void
  onToggleTag: (name: string) => void
  onToggleBatchMode: () => void
  onNewTag: () => void
  onSearchInput: (v: string) => void
}

/** 筛选行：作用域 + 主视图筛选 + 搜索框置顶一行，标签栏静默归位第二行（仍保持在 .filters 内兼容既有选择器）。 */
export function FilterBar(p: FilterBarProps) {
  const [tagQuery, setTagQuery] = useState('')
  const locale = localeTag()
  const usedTags = useMemo(() => usedNoteTags(p.tags, locale), [p.tags, locale])
  const matches = searchNoteTags(usedTags, tagQuery)
  return (
    <div className="filters notes-filters">
      <div className="notes-filters-main">
        <div className="notes-view-pills">
          {p.archivedMode ? null : (
            <>
              <button
                type="button"
                className={cx('chip', p.scopeFilter === 'normal' && 'active')}
                aria-pressed={p.scopeFilter === 'normal'}
                onClick={() => p.onSetScopeFilter('normal')}
                title={t('仅显示默认便签首页的普通便签')}
              >
                {t('普通')}
              </button>
              <button
                type="button"
                className={cx('chip', p.scopeFilter === 'project_only' && 'active')}
                aria-pressed={p.scopeFilter === 'project_only'}
                onClick={() => p.onSetScopeFilter('project_only')}
                title={t('已收纳为项目资料、从默认首页收起的活跃便签')}
              >
                <FolderKanban size={12} /> {t('项目资料')}
                {p.projectOnlyCount > 0 ? (
                  <span className={cx('chip-count', p.projectOnlyOrphanCount > 0 && 'is-warn')}>
                    {p.projectOnlyCount}
                  </span>
                ) : null}
              </button>
              <button
                type="button"
                className={cx('chip', p.scopeFilter === 'all' && 'active')}
                aria-pressed={p.scopeFilter === 'all'}
                onClick={() => p.onSetScopeFilter('all')}
                title={t('显示全部未归档便签（含项目资料）')}
              >
                {t('全部范围')}
              </button>
              <span className="notes-pill-sep" aria-hidden="true" />
              <button type="button" className={cx('chip', p.scopeFilter === 'normal' && !p.pinnedOnly && !p.tag && !p.doneFilter && 'active')} aria-pressed={p.scopeFilter === 'normal' && !p.pinnedOnly && !p.tag && !p.doneFilter} onClick={p.onShowAll}>{t('全部')}</button>
              <button type="button" className={cx('chip', p.doneFilter === '0' && 'active')} aria-pressed={p.doneFilter === '0'} onClick={() => p.onToggleDoneFilter('0')}>{t('未完成')}</button>
              <button type="button" className={cx('chip', p.doneFilter === '1' && 'active')} aria-pressed={p.doneFilter === '1'} onClick={() => p.onToggleDoneFilter('1')}>
                <CheckCircle2 size={12} /> {t('已完成')}
              </button>
              <button type="button" className={cx('chip', p.pinnedOnly && 'active')} aria-pressed={p.pinnedOnly} onClick={p.onTogglePinned}>
                <Pin size={12} /> {t('置顶')}
              </button>
              <button
                type="button"
                className={cx('chip', p.batchMode && 'active')}
                aria-pressed={p.batchMode}
                onClick={p.onToggleBatchMode}
                title={t('批量选择便签并调整显示范围')}
              >
                <ListChecks size={12} /> {t('批量整理')}
              </button>
            </>
          )}
          <button
            type="button"
            className={cx('chip', p.archivedMode && 'active')}
            aria-pressed={p.archivedMode}
            onClick={p.onToggleArchived}
            title={t('归档的便签默认不显示；在这里查看、恢复或永久删除')}
          >
            <Archive size={12} /> {t('已归档')}{p.archivedCount > 0 ? <span className="chip-count">{p.archivedCount}</span> : null}
          </button>
        </div>

        <div className="grow" />

        <div className="search-field">
          <span className="search-field-icon"><Search size={13} /></span>
          <input
            className="input input-sm"
            placeholder={t('搜索便签')}
            value={p.searchInput}
            onChange={(e) => p.onSearchInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && p.searchInput) {
                e.stopPropagation()
                p.onSearchInput('')
              }
            }}
          />
          {p.searchInput ? (
            <button
              type="button"
              className="search-field-clear"
              aria-label={t('清空搜索')}
              title={t('清空搜索')}
              onClick={() => p.onSearchInput('')}
            >
              <X size={13} />
            </button>
          ) : null}
        </div>
      </div>

      {p.archivedMode ? null : (
        <div className="notes-tag-rail">
          <input
            className="input input-sm"
            type="search"
            placeholder={t('搜索标签')}
            aria-label={t('搜索标签')}
            value={tagQuery}
            onChange={e => setTagQuery(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Escape' && tagQuery) {
                e.stopPropagation()
                setTagQuery('')
              }
            }}
          />
          <div className="notes-tag-list">
            {matches.map(tg => {
              const globalCount = tg.notes ?? 0
              const scoped = p.scopedTagCounts ? (p.scopedTagCounts[String(tg.id)] ?? 0) : undefined
              const showScoped = scoped !== undefined && scoped !== globalCount
              const scopedCount = scoped ?? 0
              const countText = scoped === undefined ? String(globalCount) : showScoped ? t('{scoped} / {global} 全局', { scoped: scopedCount, global: globalCount }) : String(scopedCount)
              const countTitle = scoped === undefined
                ? t('全局共 {n} 条带 #{tag} 的便签', { n: globalCount, tag: tg.name })
                : t('当前范围 {scoped} 条 / 全局 {global} 条（#{tag}）', { scoped: scopedCount, global: globalCount, tag: tg.name })
              return (
                <button
                  key={tg.id}
                  type="button"
                  className={cx('chip chip-tag', p.tag === tg.name && 'active', scoped === 0 && 'is-scope-empty')}
                  aria-pressed={p.tag === tg.name}
                  onClick={() => p.onToggleTag(tg.name)}
                  title={'#' + tg.name}
                >
                  <span className="notes-tag-name">#{tg.name}</span>
                  <span className="chip-count" data-scoped={showScoped ? '1' : '0'} title={countTitle}>{countText}</span>
                </button>
              )
            })}
            {!matches.length && tagQuery.trim() && <span role="status" className="muted">{t('没有匹配的标签')}</span>}
          </div>
          <button type="button" className="chip chip-tag chip-add" onClick={p.onNewTag} title={t('新建一个标签')}>
            <Plus size={12} /> {t('新标签')}
          </button>
        </div>
      )}
    </div>
  )
}
