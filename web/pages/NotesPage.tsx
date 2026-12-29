import { Relations } from '../components/Relations'
import { SavedViewsBar } from '../components/SavedViewsBar'
import { useSavedView, ViewResultsPanel } from '../components/ViewResultsPanel'
import type { NoteViewFilter, SavedViewDto } from '../../shared/views'
import { useCallback, useEffect, useState, useRef, type MouseEvent } from 'react'
import { Archive, Inbox, Pin } from 'lucide-react'
import { api, type Note, type Tag } from '../lib/api'
import { Button, Empty, Spinner, Modal } from '../components/ui'
import { useNotes } from './notes/useNotes'
import { useComposer } from './notes/useComposer'
import { Markdown } from '../components/Markdown'
import { NoteCard } from './notes/NoteCard'
import { Composer } from './notes/Composer'
import { FilterBar } from './notes/FilterBar'
import { useMasonry } from './notes/useMasonry'
import { t } from '../lib/i18n'

function NotePreview({ id, close }: { id: number; close: () => void }) {
  const [note, setNote] = useState<Note>()
  const [error, setError] = useState('')
  useEffect(() => {
    let alive = true
    api.notes.get(id).then(n => { if (alive) setNote(n) })
      .catch(e => { if (alive) setError(e.message) })
    return () => { alive = false }
  }, [id])
  return <Modal open title={t('便签') + ' #' + id} onClose={close}>
    {error ? <div role="alert">{error}</div> : note
      ? <div className="note-body"><Markdown text={note.content} attachments={note.attachments} /></div> : <Spinner />}
  {note?.archived && <span>{t('已归档')}</span>}
  {note && <Relations kind="note" id={note.id} />}
  </Modal>
}

export function NotesPage({ active, tags, refreshMeta, onOpenAsset, archivedCount, focusId, onFocusDone, initialView, onClearInitialView }: {
  active: boolean
  focusId?: number
  onFocusDone?: () => void
  initialView?: SavedViewDto | null
  onClearInitialView?: () => void
  tags: Tag[]
  refreshMeta: () => void
  onOpenAsset: (id: number) => void
  archivedCount: number
}) {
  const { savedView, setSavedView, syncView, revision, createdId, refreshView } = useSavedView()
  const refreshAll = useCallback((id?: number) => {
    refreshMeta()
    refreshView(id)
  }, [refreshMeta, refreshView])
  const N = useNotes(refreshAll, active)
  const showComposer = !!savedView || !N.archivedMode
  const C = useComposer({ visible: active && showComposer, reload: N.reload, refreshMeta: refreshAll, onError: N.setError })
  const [editView, setEditView] = useState<SavedViewDto | null>(null)
  const [previewNoteId, setPreviewNoteId] = useState<number>()
  useEffect(() => {
    if (initialView) {
      setSavedView(initialView)
      onClearInitialView?.()
    }
  }, [initialView, onClearInitialView])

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

  function renderNote(n: Note) {
    return (
      <NoteCard
        key={n.id}
        note={n}
        archivedMode={N.archivedMode}
        edit={N.edit}
        activeTag={N.tag}
        onToggleDone={() => N.toggleDone(n)}
        onTogglePin={() => N.togglePin(n)}
        onArchive={() => N.archive(n)}
        onRestore={() => N.restore(n)}
        onRemove={() => N.remove(n)}
        onCardDoubleClick={(e) => onCardDoubleClick(e, n)}
        onOpenAsset={onOpenAsset}
        onTagClick={(name) => N.setTag(N.tag === name ? null : name)}
        onError={N.setError}
      />
    )
  }

  return (
    <div className="page page-notes">
      {(focusId && onFocusDone) ? <NotePreview key={focusId} id={focusId} close={onFocusDone} /> : previewNoteId ? <NotePreview key={previewNoteId} id={previewNoteId} close={() => setPreviewNoteId(undefined)} /> : null}
      <SavedViewsBar
        resourceKind="note"
        activeView={savedView}
        onSelectView={setSavedView}
        externalEditView={editView}
        onClearExternalEdit={() => setEditView(null)}
        onChanged={refreshView}
        tags={tags}
        getCurrentFilter={(): NoteViewFilter => {
          const f: NoteViewFilter = { archived: N.archivedMode ? '1' : '0' }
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
      {savedView ? (
        <ViewResultsPanel
          view={savedView}
          onViewUpdated={syncView}
          revision={revision}
          createdId={createdId}
          onEdit={() => setEditView(savedView)}
          onOpenItem={(item) => setPreviewNoteId(Number(item.id))}
        />
      ) : <>
      <FilterBar
        archivedMode={N.archivedMode}
        archivedCount={archivedCount}
        pinnedOnly={N.pinnedOnly}
        tag={N.tag}
        doneFilter={N.doneFilter}
        usedTags={usedTags}
        searchInput={N.searchInput}
        onShowAll={() => { N.setPinnedOnly(false); N.setTag(null); N.setDoneFilter('') }}
        onToggleDoneFilter={(v) => N.setDoneFilter(N.doneFilter === v ? '' : v)}
        onTogglePinned={() => N.setPinnedOnly((v) => !v)}
        onToggleArchived={N.toggleArchivedMode}
        onToggleTag={(name) => N.setTag(N.tag === name ? null : name)}
        onNewTag={() => C.setNewTagOpen(true)}
        onSearchInput={N.setSearchInput}
      />


      {/* 筛选、翻页或别处的更新可能让正在编辑的卡片离开列表。 */}
      {!N.archivedMode && N.edit.base && !N.notes.some(n => n.id === N.edit.base?.id) && (
        <div className="note-list">
          <div className="section-title">{t('列表外的编辑草稿')}</div>
          {renderNote(N.edit.base)}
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
          <div className="note-list note-grid" ref={archivedRef}>{N.notes.map(renderNote)}</div>
        </>
      ) : (
        <>
          {N.pinned.length > 0 && !N.pinnedOnly ? (
            <>
              <div className="section-title"><Pin size={12} /> {t('置顶')}</div>
              <div className="note-list note-grid" ref={pinnedRef}>{N.pinned.map(renderNote)}</div>
              <div className="section-title">{t('全部')}</div>
            </>
          ) : null}
          <div className="note-list note-grid" ref={listRef} style={{ marginTop: N.pinned.length > 0 && !N.pinnedOnly ? 0 : 18 }}>
            {(N.pinnedOnly ? N.pinned : N.pinned.length > 0 && !N.pinnedOnly ? N.rest : N.notes).map(renderNote)}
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
