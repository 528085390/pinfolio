import { SavedViewsBar } from '../components/SavedViewsBar'
import { useSavedView, ViewResultsPanel } from '../components/ViewResultsPanel'
import type { NoteViewFilter, SavedViewDto } from '../../shared/views'
import { useCallback, useEffect, useState, useRef, type MouseEvent } from 'react'
import { Archive, FolderInput, FolderKanban, Globe, Inbox, LocateFixed, Pin } from 'lucide-react'
import { cx, type Note, type NoteScope, type Tag } from '../lib/api'
import { Button, Empty, Spinner, Modal } from '../components/ui'
import { useNotes } from './notes/useNotes'
import { useComposer } from './notes/useComposer'
import { NoteCard } from './notes/NoteCard'
import { NoteDetailModal } from './notes/NoteDetailModal'
import { NoteScopeModal, type ScopeCandidate } from './notes/NoteScopeModal'
import { Composer } from './notes/Composer'
import { FilterBar } from './notes/FilterBar'
import { useMasonry } from './notes/useMasonry'
import { t } from '../lib/i18n'

export function NotesPage({ active, tags, refreshMeta, onOpenAsset, archivedCount, projectOnlyCount = 0, projectOnlyOrphanCount = 0, focusId, onFocusDone, initialView, onClearInitialView }: {
  active: boolean
  focusId?: number
  onFocusDone?: () => void
  initialView?: SavedViewDto | null
  onClearInitialView?: () => void
  tags: Tag[]
  refreshMeta: () => void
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
  const showComposer = !!savedView || !N.archivedMode
  const C = useComposer({ visible: active && showComposer, reload: N.reload, refreshMeta: refreshAll, onError: N.setError })
  const [editView, setEditView] = useState<SavedViewDto | null>(null)
  const [previewNoteId, setPreviewNoteId] = useState<number>()
  const [batchMode, setBatchMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState<number[]>([])
  const [scopeDialog, setScopeDialog] = useState<{ targetScope: NoteScope; items: ScopeCandidate[] } | null>(null)
  const activeModalId = (focusId && onFocusDone) ? focusId : previewNoteId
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
        title: note.content,
        version: note.version,
        scope: note.scope,
        archived: note.archived,
        projects: note.projects,
        activeProjectCount: (note.projects ?? []).filter((pr) => !pr.archived).length,
      }],
    })
  }, [])

  const toggleSelect = useCallback((id: number) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }, [])

  const openBatchScope = useCallback((targetScope: NoteScope) => {
    const selectedNotes = N.notes.filter((n) => selectedIds.includes(n.id))
    if (!selectedNotes.length) return
    setScopeDialog({
      targetScope,
      items: selectedNotes.map((note) => ({
        id: note.id,
        title: note.content,
        version: note.version,
        scope: note.scope,
        archived: note.archived,
        projects: note.projects,
        activeProjectCount: (note.projects ?? []).filter((pr) => !pr.archived).length,
      })),
    })
  }, [N.notes, selectedIds])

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

  const usedTags = tags.filter((tg) => (tg.notes || 0) > 0)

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
    const isArchived = opts?.archivedOverride ?? N.archivedMode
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
        selectable={batchMode && !isArchived}
        selected={selectedIds.includes(n.id)}
        onToggleSelect={() => toggleSelect(n.id)}
        onChangeScope={openSingleScope}
        onToggleDone={() => { void N.toggleDone(n) }}
        onTogglePin={() => { void N.togglePin(n) }}
        onArchive={() => { void N.archive(n) }}
        onRestore={() => { void N.restore(n) }}
        onRemove={() => { void handleRemove(n) }}
        onCardDoubleClick={(e) => onCardDoubleClick(e, n)}
        onOpenAsset={onOpenAsset}
        onTagClick={handleTagClick}
        onError={N.setError}
      />
    )
  }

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
        usedTags={usedTags}
        searchInput={N.searchInput}
        batchMode={batchMode}
        onShowAll={() => { N.setScopeFilter('normal'); N.setPinnedOnly(false); N.setTag(null); N.setDoneFilter(''); setSelectedIds([]) }}
        onSetScopeFilter={(next) => { N.setScopeFilter(next); setSelectedIds([]) }}
        onToggleDoneFilter={(v) => N.setDoneFilter(N.doneFilter === v ? '' : v)}
        onTogglePinned={() => N.setPinnedOnly((v) => !v)}
        onToggleArchived={() => { N.toggleArchivedMode(); setBatchMode(false); setSelectedIds([]) }}
        onToggleTag={(name) => N.setTag(N.tag === name ? null : name)}
        onToggleBatchMode={() => { setBatchMode((v) => !v); setSelectedIds([]) }}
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

      {!N.archivedMode && batchMode && (
        <div className="scope-batch-bar" role="region" aria-label={t('批量整理')}>
          <span>{t('已选择 {n} 条', { n: selectedIds.length })}</span>
          <div className="grow" />
          <Button size="sm" variant="ghost" disabled={selectedIds.length === 0} onClick={() => openBatchScope('project_only')}>
            <FolderInput size={13} /> {t('批量收纳到项目')}
          </Button>
          <Button size="sm" variant="ghost" disabled={selectedIds.length === 0} onClick={() => openBatchScope('normal')}>
            <Globe size={13} /> {t('批量恢复全局显示')}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => { setBatchMode(false); setSelectedIds([]) }}>
            {t('退出批量')}
          </Button>
        </div>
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

      {N.loading && N.notes.length === 0 ? (
        <div className="empty"><Spinner /></div>
      ) : N.notes.length === 0 ? (
        <Empty
          icon={N.archivedMode ? <Archive size={22} /> : <Inbox size={22} />}
          title={N.archivedMode
            ? (N.q ? t('没有匹配的归档便签') : t('还没有归档的便签'))
            : N.q || N.tag || N.doneFilter || N.pinnedOnly ? t('没有匹配的便签') : t('还没有便签')}
          text={N.archivedMode
            ? (N.q ? t('换个关键词试试。') : t('点便签右上角的「归档」把用不着的收起来；归档后默认不显示，只在这里看得到。'))
            : N.q || N.tag || N.doneFilter || N.pinnedOnly ? t('换个关键词，或清掉筛选条件。') : t('在上面写第一条。用 #标签 归类，点 📌 置顶，点左边的圆圈标记完成。')}
          action={N.archivedMode ? (
            N.q ? (
              <Button variant="ghost" size="sm" onClick={() => N.setSearchInput('')}>{t('清空搜索')}</Button>
            ) : (
              <Button variant="ghost" size="sm" onClick={N.toggleArchivedMode}>{t('返回便签')}</Button>
            )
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
            setDataEpoch((v) => v + 1)
            setSelectedIds((prev) => prev.filter((id) => !res.results.some((r) => r.id === id && r.ok)))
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
