import { SavedViewsBar } from '../components/SavedViewsBar'
import { useSavedView, ViewResultsPanel } from '../components/ViewResultsPanel'
import type { NoteViewFilter, SavedViewDto } from '../../shared/views'
import { useCallback, useEffect, useState, useRef, type MouseEvent } from 'react'
import { Archive, FolderInput, FolderKanban, Globe, Inbox, LocateFixed, Pin, X } from 'lucide-react'
import { api, cx, type BatchScopeResult, type Note, type NoteScope, type Tag } from '../lib/api'
import { noteHeading } from '../../shared/note-preview'
import { Button, Empty, Spinner, Modal } from '../components/ui'
import { notesFilterKey, useNotes } from './notes/useNotes'
import { useComposer } from './notes/useComposer'
import { NoteCard } from './notes/NoteCard'
import { NoteDetailModal } from './notes/NoteDetailModal'
import { NoteScopeModal, type ScopeCandidate } from './notes/NoteScopeModal'
import { Composer } from './notes/Composer'
import { FilterBar } from './notes/FilterBar'
import { useMasonry } from './notes/useMasonry'
import { notePreviewLabels, t } from '../lib/i18n'

export function NotesPage({ active, tags, refreshMeta, applyScopeBatch, onOpenAsset, archivedCount, projectOnlyCount = 0, projectOnlyOrphanCount = 0, focusId, onFocusDone, initialView, onClearInitialView }: {
  active: boolean
  focusId?: number
  onFocusDone?: () => void
  initialView?: SavedViewDto | null
  onClearInitialView?: () => void
  tags: Tag[]
  refreshMeta: () => void
  applyScopeBatch?: (result: BatchScopeResult) => void
  onOpenAsset: (id: number) => void
  archivedCount: number
  projectOnlyCount?: number
  projectOnlyOrphanCount?: number
}) {
  const { savedView, setSavedView, syncView, revision, createdId, checkReason, refreshView } = useSavedView()
  const savedViewRef = useRef<SavedViewDto | null>(savedView)
  savedViewRef.current = savedView
  const [dataEpoch, setDataEpoch] = useState(0)
  const [focusedNote, setFocusedNote] = useState<Note | null>(null)
  const [scrollToId, setScrollToId] = useState<number | null>(null)
  const [highlightedId, setHighlightedId] = useState<number | null>(null)
  const [viewNotice, setViewNotice] = useState<{ id: number; matches: boolean } | null>(null)
  // 当前范围（普通/项目资料/全部范围）内每个标签的匹配条数；与全局计数并列展示，不修改标签本身。
  const [tagScopeCounts, setTagScopeCounts] = useState<Record<string, number> | null>(null)
  const refreshAll = useCallback((id?: number, reason?: 'created' | 'saved') => {
    refreshMeta()
    refreshView(id, reason)
  }, [refreshMeta, refreshView])
  const onNoteMutated = useCallback((saved: Note) => {
    setDataEpoch((v) => v + 1)
    setFocusedNote((prev) => (prev?.id === saved.id ? saved : prev))
    if (savedViewRef.current) refreshView(saved.id, 'saved')
  }, [refreshView])
  const N = useNotes(refreshAll, active, onNoteMutated)
  const tagCountsKey = `${N.loadedKey}|${N.total}|${dataEpoch}|${N.notes.map((n) => n.id + ':' + n.version + ':' + n.content.length).join(',')}|${tags.map((tg) => tg.id + ':' + tg.name).join(',')}`
  useEffect(() => {
    if (!active || N.archivedMode) { setTagScopeCounts(null); return }
    const ctrl = new AbortController()
    api.tags.noteCounts({ scope: N.scopeFilter, archived: false }, { signal: ctrl.signal }).then((res) => {
      if (!ctrl.signal.aborted) setTagScopeCounts(res.counts)
    }).catch(() => {
      if (!ctrl.signal.aborted) setTagScopeCounts(null)
    })
    return () => ctrl.abort()
  }, [active, N.archivedMode, N.scopeFilter, tagCountsKey])
  const showComposer = !!savedView || !N.archivedMode
  const C = useComposer({ visible: active && showComposer, reload: N.reload, refreshMeta: refreshAll, onError: N.setError })
  const [editView, setEditView] = useState<SavedViewDto | null>(null)
  const [previewNoteId, setPreviewNoteId] = useState<number>()
  const [batchMode, setBatchMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState<number[]>([])
  const [selectionNotice, setSelectionNotice] = useState<{ kind: 'filter' | 'stale'; count: number; ids: number[] } | null>(null)
  const [scopeDialog, setScopeDialog] = useState<{ targetScope: NoteScope; items: ScopeCandidate[] } | null>(null)
  const searchTrimmed = N.searchInput.trim()
  const filterTupleKey = notesFilterKey({
    archivedMode: N.archivedMode,
    scopeFilter: N.scopeFilter,
    tag: N.tag,
    doneFilter: N.doneFilter,
    pinnedOnly: N.pinnedOnly,
    q: searchTrimmed,
  })
  const loadedFilterKey = notesFilterKey({
    archivedMode: N.archivedMode,
    scopeFilter: N.scopeFilter,
    tag: N.tag,
    doneFilter: N.doneFilter,
    pinnedOnly: N.pinnedOnly,
    q: N.q,
  })
  const searchPending = searchTrimmed !== N.q
  const listSynced = !N.loading && !searchPending && N.loadedKey === loadedFilterKey
  // 普通 ↔ 归档切换：列表数据尚未对应当前视图时只渲染加载骨架，绝不用归档/普通动作渲染另一视图的旧记录。
  const modePending = N.loadedArchivedMode !== N.archivedMode
  const prevFilterTupleRef = useRef(filterTupleKey)
  const prevSavedViewActiveRef = useRef(!!savedView)
  const activeModalId = (focusId && onFocusDone) ? focusId : previewNoteId

  // 切换任意筛选条件时清空批量选择并给出原因提示；避免跨筛选隐式保留导致工具栏与弹窗数量不一致。
  useEffect(() => {
    if (prevFilterTupleRef.current === filterTupleKey) return
    prevFilterTupleRef.current = filterTupleKey
    if (N.archivedMode) {
      setBatchMode(false)
      setSelectedIds([])
      setSelectionNotice(null)
      return
    }
    setSelectedIds((prev) => {
      if (prev.length === 0) return prev
      setSelectionNotice({ kind: 'filter', count: prev.length, ids: prev })
      return []
    })
  }, [filterTupleKey, N.archivedMode])

  // 进出保存视图时清空批量状态，避免返回后残留旧选择。
  useEffect(() => {
    const isSaved = !!savedView
    if (prevSavedViewActiveRef.current === isSaved) return
    prevSavedViewActiveRef.current = isSaved
    setBatchMode(false)
    setSelectedIds([])
    setSelectionNotice(null)
  }, [savedView])

  // 列表同步完成后，若已选便签因刷新/并发删除/归档/切换完成或置顶而离开当前视图，独立提示并移除失效项。
  useEffect(() => {
    if (!batchMode || !listSynced || selectedIds.length === 0) return
    const available = new Set(N.notes.filter((n) => !n.archived).map((n) => n.id))
    const dropped = selectedIds.filter((id) => !available.has(id))
    if (dropped.length === 0) return
    setSelectedIds((prev) => prev.filter((id) => available.has(id)))
    setSelectionNotice({ kind: 'stale', count: dropped.length, ids: dropped })
  }, [batchMode, listSynced, N.notes, selectedIds])
  useEffect(() => {
    if (initialView) {
      setSavedView(initialView)
      onClearInitialView?.()
    }
  }, [initialView, onClearInitialView])
  useEffect(() => {
    setViewNotice(null)
  }, [activeModalId])
  useEffect(() => {
    if (!active || savedView || scrollToId === null) return
    const targetId = scrollToId
    const raf = requestAnimationFrame(() => {
      const el = document.getElementById('note-' + targetId)
      if (!el) return
      el.scrollIntoView({ behavior: 'auto', block: 'center' })
      setHighlightedId(targetId)
      setScrollToId(null)
    })
    return () => cancelAnimationFrame(raf)
  }, [active, savedView, scrollToId, N.notes, focusedNote])
  useEffect(() => {
    if (highlightedId === null) return
    const timer = window.setTimeout(() => setHighlightedId(null), 2500)
    return () => window.clearTimeout(timer)
  }, [highlightedId])

  const dirty = C.dirty || N.edit.dirty
  useEffect(() => {
    if (!dirty) return
    function warn(event: BeforeUnloadEvent) {
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])

  // 三个列表各自排瀑布流（归档 / 置顶 / 其余），卡片高度变了就重量一遍。
  const archivedRef = useRef<HTMLDivElement | null>(null)
  const pinnedRef = useRef<HTMLDivElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  useMasonry(archivedRef, [active, N.notes])
  useMasonry(pinnedRef, [active, N.pinned])
  useMasonry(listRef, [active, N.notes, N.pinned, N.rest, N.pinnedOnly, N.edit.base?.id])

  const closeModal = useCallback(() => {
    setViewNotice(null)
    if (focusId && onFocusDone) onFocusDone()
    else setPreviewNoteId(undefined)
  }, [focusId, onFocusDone])

  const locateNote = useCallback((note: Note) => {
    closeModal()
    if (savedView) setSavedView(null)
    const scopeMatches = N.archivedMode || N.scopeFilter === 'all' || N.scopeFilter === note.scope
    const inList = N.notes.some((x) => x.id === note.id) && N.archivedMode === note.archived && scopeMatches
    setFocusedNote(inList ? null : note)
    setScrollToId(note.id)
  }, [closeModal, savedView, setSavedView, N.notes, N.archivedMode, N.scopeFilter])

  const openSingleScope = useCallback((note: Note, targetScope: NoteScope) => {
    setScopeDialog({
      targetScope,
      items: [{
        id: note.id,
        title: noteHeading(note.content, undefined, notePreviewLabels()) || t('无标题'),
        version: note.version,
        scope: note.scope,
        archived: note.archived,
        projects: note.projects,
        activeProjectCount: (note.projects ?? []).filter((pr) => !pr.archived).length,
      }],
    })
  }, [])

  const toggleSelect = useCallback((id: number) => {
    setSelectedIds((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id)
      setSelectionNotice((notice) => (notice?.kind === 'filter' ? null : notice))
      return [...prev, id]
    })
  }, [])

  const openBatchScope = useCallback((targetScope: NoteScope) => {
    if (!listSynced || selectedIds.length === 0) return
    const selectedNotes = N.notes.filter((n) => !n.archived && selectedIds.includes(n.id))
    const validIds = new Set(selectedNotes.map((n) => n.id))
    const dropped = selectedIds.filter((id) => !validIds.has(id))
    if (dropped.length > 0) {
      setSelectedIds(selectedNotes.map((n) => n.id))
      setSelectionNotice({ kind: 'stale', count: dropped.length, ids: dropped })
      return
    }
    setScopeDialog({
      targetScope,
      items: selectedNotes.map((note) => ({
        id: note.id,
        title: noteHeading(note.content, undefined, notePreviewLabels()) || t('无标题'),
        version: note.version,
        scope: note.scope,
        archived: note.archived,
        projects: note.projects,
        activeProjectCount: (note.projects ?? []).filter((pr) => !pr.archived).length,
      })),
    })
  }, [listSynced, N.notes, selectedIds])

  const handleRemove = useCallback(async (n: Note) => {
    const deleted = await N.remove(n)
    if (deleted) {
      setFocusedNote((prev) => (prev?.id === n.id ? null : prev))
      if (savedViewRef.current) refreshView()
    }
    return deleted
  }, [N.remove, refreshView])

  const handleTagClick = useCallback((name: string) => {
    if (savedViewRef.current) setSavedView(null)
    N.setTag(N.tag === name ? null : name)
  }, [setSavedView, N.setTag, N.tag])

  const clearEditError = useCallback(() => N.setError(''), [N.setError])

  if (!active) return null

  // 双击卡片切换完成状态（避开按钮、链接、标签、编辑框这些自带交互的元素）
  function onCardDoubleClick(e: MouseEvent<HTMLElement>, n: Note) {
    if (N.edit.base?.id === n.id) return
    const target = e.target as HTMLElement
    if (target.closest('button, a, input, textarea, select, .tag')) return
    const sel = window.getSelection()
    if (sel && !sel.isCollapsed) sel.removeAllRanges()
    N.toggleDone(n)
  }

  function renderNote(n: Note, opts?: { archivedOverride?: boolean; focused?: boolean; allowId?: boolean }) {
    // 视图只读状态优先取记录真实归档状态；聚焦定位的归档便签按记录自身状态只读。
    const isArchived = opts?.archivedOverride ?? n.archived
    return (
      <NoteCard
        key={n.id}
        id={opts?.allowId === false ? undefined : 'note-' + n.id}
        focused={opts?.focused || highlightedId === n.id}
        hideEditor={activeModalId === n.id}
        note={n}
        archivedMode={isArchived}
        edit={N.edit}
        activeTag={N.tag}
        selectable={batchMode && !isArchived && !modePending}
        selected={selectedIds.includes(n.id)}
        onToggleSelect={() => toggleSelect(n.id)}
        onChangeScope={openSingleScope}
        onToggleDone={() => N.toggleDone(n)}
        onTogglePin={() => N.togglePin(n)}
        onArchive={() => N.archive(n)}
        onRestore={() => N.restore(n)}
        onRemove={() => handleRemove(n)}
        onCardDoubleClick={(e) => onCardDoubleClick(e, n)}
        onOpenAsset={onOpenAsset}
        onTagClick={handleTagClick}
        onError={N.setError}
      />
    )
  }

  const activeTagInfo = N.tag ? tags.find((tg) => tg.name === N.tag) : undefined
  const scopedActiveTagCount = activeTagInfo && tagScopeCounts ? (tagScopeCounts[String(activeTagInfo.id)] ?? 0) : undefined
  const activeTagName = N.tag ?? ''
  const tagZeroInScope = !N.archivedMode && !N.q && !!N.tag && scopedActiveTagCount === 0 && (activeTagInfo?.notes ?? 0) > 0
  const tagOnlyArchived = tagZeroInScope && N.scopeFilter === 'all'
  const scopeLabel = N.scopeFilter === 'project_only' ? t('项目资料') : N.scopeFilter === 'all' ? t('全部范围') : t('普通')

  const editOutsideList = !!N.edit.base && (
    savedView
      ? activeModalId !== N.edit.base.id
      : (!N.notes.some((n) => n.id === N.edit.base?.id) && focusedNote?.id !== N.edit.base?.id)
  )

  return (
    <div className="page page-notes">
      {activeModalId ? (
        <NoteDetailModal
          key={activeModalId}
          id={activeModalId}
          close={closeModal}
          edit={N.edit}
          editError={N.error}
          clearEditError={clearEditError}
          activeTag={N.tag}
          onChangeScope={openSingleScope}
          onToggleDone={N.toggleDone}
          onTogglePin={N.togglePin}
          onArchive={N.archive}
          onRestore={N.restore}
          onRemove={handleRemove}
          onOpenAsset={onOpenAsset}
          onTagClick={handleTagClick}
          onLocate={locateNote}
          viewNotice={viewNotice}
          dataEpoch={dataEpoch}
        />
      ) : null}
      <SavedViewsBar
        resourceKind="note"
        activeView={savedView}
        onSelectView={setSavedView}
        externalEditView={editView}
        onClearExternalEdit={() => setEditView(null)}
        onChanged={refreshView}
        tags={tags}
        getCurrentFilter={(): NoteViewFilter => {
          const f: NoteViewFilter = {
            archived: N.archivedMode ? '1' : '0',
            ...(N.archivedMode ? {} : { scope: N.scopeFilter }),
          }
          if (N.tag) {
            const match = tags.find((tg) => tg.name === N.tag)
            if (match) f.tagIds = [match.id]
          }
          if (N.pinnedOnly) f.pinned = true
          if (N.doneFilter === '0' || N.doneFilter === '1') f.done = N.doneFilter
          if (N.searchInput.trim()) f.q = N.searchInput.trim()
          return f
        }}
      />
      {showComposer && <Composer c={C} tags={tags} />}
      {N.error ? <div className="alert" style={{ marginTop: 14 }}>{N.error}</div> : null}
      {/* 筛选、翻页、保存视图或别处的更新可能让正在编辑的卡片离开当前视图。 */}
      {editOutsideList && N.edit.base && (
        <div className="note-list">
          <div className="section-title">{t('列表外的编辑草稿')}</div>
          {renderNote(N.edit.base, { allowId: false })}
        </div>
      )}
      {savedView ? (
        <ViewResultsPanel
          view={savedView}
          onViewUpdated={syncView}
          revision={revision}
          createdId={createdId}
          checkReason={checkReason}
          onCheckResult={(id, matches, reason) => {
            if (reason === 'saved') setViewNotice({ id, matches })
          }}
          onEdit={() => setEditView(savedView)}
          onOpenItem={(item) => setPreviewNoteId(Number(item.id))}
        />
      ) : <>
      <FilterBar
        archivedMode={N.archivedMode}
        archivedCount={archivedCount}
        scopeFilter={N.scopeFilter}
        projectOnlyCount={projectOnlyCount}
        projectOnlyOrphanCount={projectOnlyOrphanCount}
        pinnedOnly={N.pinnedOnly}
        tag={N.tag}
        doneFilter={N.doneFilter}
        tags={tags}
        scopedTagCounts={N.archivedMode ? null : tagScopeCounts}
        searchInput={N.searchInput}
        batchMode={batchMode}
        onShowAll={() => { N.setScopeFilter('normal'); N.setPinnedOnly(false); N.setTag(null); N.setDoneFilter('') }}
        onSetScopeFilter={(next) => { N.setScopeFilter(next) }}
        onToggleDoneFilter={(v) => N.setDoneFilter(N.doneFilter === v ? '' : v)}
        onTogglePinned={() => N.setPinnedOnly((v) => !v)}
        onToggleArchived={() => { N.toggleArchivedMode(); setBatchMode(false); setSelectedIds([]); setSelectionNotice(null) }}
        onToggleTag={(name) => N.setTag(N.tag === name ? null : name)}
        onToggleBatchMode={() => { setBatchMode((v) => !v); setSelectedIds([]); setSelectionNotice(null) }}
        onNewTag={() => C.setNewTagOpen(true)}
        onSearchInput={N.setSearchInput}
      />

      {!N.archivedMode && N.scopeFilter === 'normal' && projectOnlyCount > 0 && (
        <div className={cx('scope-entry-bar', projectOnlyOrphanCount > 0 && 'is-warn')} role="status">
          <FolderKanban size={14} />
          <span>
            {t('已收起 {n} 条项目资料', { n: projectOnlyCount })}
            {projectOnlyOrphanCount > 0 ? ` · ${t('{n} 条未关联活跃项目，请核对或恢复', { n: projectOnlyOrphanCount })}` : ''}
          </span>
          <div className="grow" />
          <Button variant="ghost" size="sm" onClick={() => N.setScopeFilter('project_only')}>
            {t('查看项目资料')}
          </Button>
          {N.q ? (
            <Button variant="ghost" size="sm" onClick={() => N.setScopeFilter('all')}>
              {t('搜全部范围')}
            </Button>
          ) : null}
        </div>
      )}

      {!N.archivedMode && N.scopeFilter === 'project_only' && (
        <div className={cx('scope-entry-bar', projectOnlyOrphanCount > 0 && 'is-warn')} role="status">
          <FolderKanban size={14} />
          <span>
            {t('项目资料视图：这些便签仍处于活跃状态，仅从默认首页收起。')}
            {projectOnlyOrphanCount > 0 ? ` ${t('{n} 条未关联活跃项目，可在此恢复全局显示。', { n: projectOnlyOrphanCount })}` : ''}
          </span>
        </div>
      )}

      {!N.archivedMode && !modePending && batchMode && (
        <>
          <div className="scope-batch-bar" role="region" aria-label={t('批量整理')}>
            <span>{t('已选择 {n} 条', { n: selectedIds.length })}</span>
            <span className="scope-batch-hint">{t('仅作用于当前筛选与已加载列表')}</span>
            <div className="grow" />
            {selectedIds.length > 0 ? (
              <Button size="sm" variant="ghost" onClick={() => { setSelectedIds([]); setSelectionNotice(null) }}>
                {t('清空已选')}
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              disabled={selectedIds.length === 0 || !listSynced}
              title={!listSynced ? t('列表更新中，请稍候再操作') : selectedIds.length === 0 ? t('请先在下方勾选至少一条便签') : undefined}
              onClick={() => openBatchScope('project_only')}
            >
              <FolderInput size={13} /> {t('批量收纳到项目')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={selectedIds.length === 0 || !listSynced}
              title={!listSynced ? t('列表更新中，请稍候再操作') : selectedIds.length === 0 ? t('请先在下方勾选至少一条便签') : undefined}
              onClick={() => openBatchScope('normal')}
            >
              <Globe size={13} /> {t('批量恢复全局显示')}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => { setBatchMode(false); setSelectedIds([]); setSelectionNotice(null) }}>
              {t('退出批量')}
            </Button>
          </div>
          {selectionNotice ? (
            <div className={cx('scope-batch-notice', selectionNotice.kind === 'stale' && 'is-warn')} role="status">
              <span>
                {selectionNotice.kind === 'filter'
                  ? t('筛选条件已改变，已清空原选择的 {n} 条便签（{ids}）', {
                      n: selectionNotice.count,
                      ids: selectionNotice.ids.slice(0, 5).map((id) => `#${id}`).join(', ') + (selectionNotice.ids.length > 5 ? '…' : ''),
                    })
                  : t('已移除 {n} 条失效或不在当前列表的选择（{ids}）', {
                      n: selectionNotice.count,
                      ids: selectionNotice.ids.slice(0, 5).map((id) => `#${id}`).join(', ') + (selectionNotice.ids.length > 5 ? '…' : ''),
                    })}
              </span>
              <button
                type="button"
                className="scope-batch-notice-close"
                aria-label={t('关闭提示')}
                title={t('关闭提示')}
                onClick={() => setSelectionNotice(null)}
              >
                <X size={13} />
              </button>
            </div>
          ) : null}
        </>
      )}

      {focusedNote && !N.notes.some((n) => n.id === focusedNote.id) && (
        <div className="note-focused-wrap">
          <div className="section-title">
            <LocateFixed size={12} /> {t('定位的便签')}
            {focusedNote.archived ? ` · ${t('已归档 · 只读')}` : focusedNote.scope === 'project_only' ? ` · ${t('项目资料')}` : ''}
            <Button variant="ghost" size="sm" style={{ marginLeft: 'auto' }} onClick={() => setFocusedNote(null)}>
              {t('取消定位')}
            </Button>
          </div>
          {renderNote(focusedNote, { archivedOverride: focusedNote.archived, focused: true })}
        </div>
      )}

      {modePending ? (
        <div className="note-list note-grid" role="status" aria-live="polite" aria-busy="true" aria-label={t('正在加载列表…')}>
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="note note-skeleton" aria-hidden="true">
              <div className="note-skeleton-line" style={{ width: '42%' }} />
              <div className="note-skeleton-line" />
              <div className="note-skeleton-line" style={{ width: '78%' }} />
              <span className="note-skeleton-text">{t('正在加载列表…')}</span>
            </div>
          ))}
        </div>
      ) : N.loading && N.notes.length === 0 ? (
        <div className="empty"><Spinner /></div>
      ) : N.notes.length === 0 ? (
        <Empty
          icon={N.archivedMode ? <Archive size={22} /> : <Inbox size={22} />}
          title={N.archivedMode
            ? (N.q ? t('没有匹配的归档便签') : t('还没有归档的便签'))
            : tagOnlyArchived
              ? t('#{tag} 的匹配便签均已归档', { tag: activeTagName })
              : tagZeroInScope
                ? t('当前范围「{scope}」没有 #{tag} 的便签', { scope: scopeLabel, tag: activeTagName })
                : N.q || N.tag || N.doneFilter || N.pinnedOnly ? t('没有匹配的便签') : t('还没有便签')}
          text={N.archivedMode
            ? (N.q ? t('换个关键词试试。') : t('点便签右上角的「归档」把用不着的收起来；归档后默认不显示，只在这里看得到。'))
            : tagOnlyArchived
              ? t('全局共有 {n} 条带 #{tag} 的便签，均已归档；可切换到已归档视图查看或恢复。', { n: activeTagInfo?.notes ?? 0, tag: activeTagName })
              : tagZeroInScope
                ? t('全局共有 {n} 条带 #{tag} 的便签；这些标签与便签都还在，只是当前范围匹配 0 条。', { n: activeTagInfo?.notes ?? 0, tag: activeTagName })
                : N.q || N.tag || N.doneFilter || N.pinnedOnly ? t('换个关键词，或清掉筛选条件。') : t('在上面写第一条。用 #标签 归类，点 📌 置顶，点左边的圆圈标记完成。')}
          action={N.archivedMode ? (
            N.q ? (
              <Button variant="ghost" size="sm" onClick={() => N.setSearchInput('')}>{t('清空搜索')}</Button>
            ) : (
              <Button variant="ghost" size="sm" onClick={N.toggleArchivedMode}>{t('返回便签')}</Button>
            )
          ) : tagZeroInScope ? (
            <div className="row" style={{ justifyContent: 'center', gap: 8, flexWrap: 'wrap' }}>
              {tagOnlyArchived ? (
                <Button variant="primary" size="sm" onClick={N.toggleArchivedMode}>{t('查看已归档')}</Button>
              ) : (
                <Button variant="primary" size="sm" onClick={() => N.setScopeFilter('all')}>{t('在全部范围查看')}</Button>
              )}
              <Button
                variant="ghost"
                size="sm"
                onClick={() => { N.setPinnedOnly(false); N.setTag(null); N.setDoneFilter(''); N.setSearchInput('') }}
              >
                {t('清空筛选')}
              </Button>
            </div>
          ) : N.q || N.tag || N.doneFilter || N.pinnedOnly ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => { N.setPinnedOnly(false); N.setTag(null); N.setDoneFilter(''); N.setSearchInput('') }}
            >
              {t('清空筛选')}
            </Button>
          ) : (
            <Button variant="primary" size="sm" onClick={() => C.taRef.current?.focus()}>
              {t('写第一条便签')}
            </Button>
          )}
        />
      ) : N.archivedMode ? (
        <>
          <div className="section-title"><Archive size={12} /> {t('已归档 · 只读')}</div>
          <div className="note-list note-grid" ref={archivedRef}>{N.notes.map((n) => renderNote(n))}</div>
        </>
      ) : (
        <>
          {N.pinned.length > 0 && !N.pinnedOnly ? (
            <>
              <div className="section-title"><Pin size={12} /> {t('置顶')}</div>
              <div className="note-list note-grid" ref={pinnedRef}>{N.pinned.map((n) => renderNote(n))}</div>
              <div className="section-title">{t('全部')}</div>
            </>
          ) : null}
          <div className="note-list note-grid" ref={listRef} style={{ marginTop: N.pinned.length > 0 && !N.pinnedOnly ? 0 : 18 }}>
            {(N.pinnedOnly ? N.pinned : N.pinned.length > 0 && !N.pinnedOnly ? N.rest : N.notes).map((n) => renderNote(n))}
          </div>
        </>
      )}

      {N.hasMore ? (
        <div style={{ display: 'flex', justifyContent: 'center', marginTop: 18 }}>
          <Button variant="ghost" size="sm" onClick={N.loadMore} disabled={N.loadingMore}>
            {N.loadingMore ? <Spinner /> : null}
            {t('加载更多（已显示 {shown} / 共 {total}）', { shown: N.notes.length, total: N.total })}
          </Button>
        </div>
      ) : null}
      </>}

      {scopeDialog ? (
        <NoteScopeModal
          targetScope={scopeDialog.targetScope}
          items={scopeDialog.items}
          onClose={() => setScopeDialog(null)}
          onDone={(res) => {
            applyScopeBatch?.(res)
            setDataEpoch((v) => v + 1)
            const doneIds = new Set(res.results.filter((r) => r.ok).map((r) => r.id))
            const goneIds = res.results
              .filter((r) => !r.ok && (r.code === 'not_found' || r.code === 'note_archived'))
              .map((r) => r.id)
            const dropIds = new Set([...doneIds, ...goneIds])
            setSelectedIds((prev) => prev.filter((id) => !dropIds.has(id)))
            if (goneIds.length > 0) {
              setSelectionNotice({ kind: 'stale', count: goneIds.length, ids: goneIds })
            }
            setFocusedNote((prev) => {
              if (!prev) return prev
              const hit = res.results.find((r) => r.id === prev.id && r.ok)
              return hit && hit.ok ? { ...prev, scope: hit.scope, version: hit.version, projects: hit.projects } : prev
            })
            void N.reload()
            refreshAll()
          }}
        />
      ) : null}

      <Modal
        open={C.newTagOpen}
        onClose={() => C.setNewTagOpen(false)}
        title={t('新建标签')}
        width={380}
        footer={
          <>
            <Button variant="ghost" onClick={() => C.setNewTagOpen(false)}>{t('取消')}</Button>
            <Button variant="primary" onClick={C.createTag} disabled={!C.newTagName.trim()}>{t('创建')}</Button>
          </>
        }
      >
        <div className="field">
          <label>{t('名称')}</label>
          <input
            className="input"
            value={C.newTagName}
            autoFocus
            placeholder={t('例如：待办')}
            onChange={(e) => C.setNewTagName(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') C.createTag() }}
          />
          <span className="hint">{t('创建后会直接插到便签里；也可以只在设置页管理。')}</span>
        </div>
        <div className="field">
          <label>{t('颜色')}</label>
          <input
            type="color"
            value={C.newTagColor}
            onChange={(e) => C.setNewTagColor(e.target.value)}
            style={{ width: 52, height: 34, padding: 2, background: 'var(--surface)', border: '1px solid var(--line)', borderRadius: 8 }}
          />
        </div>
      </Modal>
    </div>
  )
}
