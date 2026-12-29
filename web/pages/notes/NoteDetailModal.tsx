import { useCallback, useEffect, useState, type MouseEvent } from 'react'
import { Archive, FolderKanban, LocateFixed, Pencil } from 'lucide-react'
import { api, cx, type Note, type NoteScope } from '../../lib/api'
import { Button, Modal, Spinner } from '../../components/ui'
import { NoteCard } from './NoteCard'
import type { useNoteEdit } from './useNoteEdit'
import { t } from '../../lib/i18n'

export type NoteDetailModalProps = {
  id: number
  close: () => void
  edit: ReturnType<typeof useNoteEdit>
  editError: string
  clearEditError: () => void
  activeTag: string | null
  onChangeScope?: (note: Note, nextScope: NoteScope) => void
  onToggleDone: (n: Note) => Promise<Note | undefined>
  onTogglePin: (n: Note) => Promise<Note | undefined>
  onArchive: (n: Note) => Promise<Note | undefined>
  onRestore: (n: Note) => Promise<Note | undefined>
  onRemove: (n: Note) => Promise<boolean>
  onOpenAsset: (id: number) => void
  onTagClick: (name: string) => void
  onLocate: (note: Note) => void
  viewNotice?: { id: number; matches: boolean } | null
  dataEpoch: number
}

/**
 * 便签操作弹窗（供 Ctrl+K、保存视图结果、关系面板、收件箱转换等所有入口复用）。
 * 直接渲染同一个 NoteCard 与 useNoteEdit，不另造编辑器，沿用上传/409/草稿保护与归档只读规则。
 */
export function NoteDetailModal(p: NoteDetailModalProps) {
  const { id, close, edit, dataEpoch } = p
  const [note, setNote] = useState<Note>()
  const [error, setError] = useState('')
  const [actionError, setActionError] = useState('')
  const [reloadTick, setReloadTick] = useState(0)
  const editing = edit.base?.id === id && !!note && !note.archived

  useEffect(() => {
    let alive = true
    setError('')
    api.notes.get(id)
      .then((n) => {
        if (alive) setNote(n)
      })
      .catch((e: Error) => {
        if (alive) {
          setNote(undefined)
          setError(e.message)
        }
      })
    return () => { alive = false }
  }, [id, dataEpoch, reloadTick])

  const canLeave = useCallback(() => {
    if (edit.base?.id === id) {
      if (edit.locked) return false
      if (!edit.cancel()) return false
    }
    return true
  }, [edit, id])

  const handleClose = useCallback(() => {
    if (!canLeave()) return
    p.clearEditError()
    close()
  }, [canLeave, close, p.clearEditError])

  async function runFlag(action: (n: Note) => Promise<Note | undefined>) {
    if (!note) return
    setActionError('')
    p.clearEditError()
    try {
      const updated = await action(note)
      if (updated) setNote(updated)
    } catch (e) {
      setActionError((e as Error).message)
    }
  }

  async function handleRemove() {
    if (!note) return
    setActionError('')
    try {
      const deleted = await p.onRemove(note)
      if (deleted) close()
    } catch (e) {
      setActionError((e as Error).message)
    }
  }

  function handleCardDoubleClick(e: MouseEvent<HTMLElement>) {
    if (!note || note.archived || editing) return
    const target = e.target as HTMLElement
    if (target.closest('button, a, input, textarea, select, .tag')) return
    const sel = window.getSelection()
    if (sel && !sel.isCollapsed) sel.removeAllRanges()
    void runFlag(p.onToggleDone)
  }

  const visibleError = actionError || p.editError

  return (
    <Modal
      open
      title={t('便签') + ' #' + id}
      onClose={handleClose}
      footer={
        <div className="note-modal-foot">
          {note ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={edit.locked}
              onClick={() => {
                if (!canLeave()) return
                p.clearEditError()
                p.onLocate(note)
              }}
            >
              <LocateFixed size={13} /> {t('定位原卡片')}
            </Button>
          ) : null}
          <div className="note-modal-foot-right">
            {note && !note.archived && !editing ? (
              <Button
                variant="primary"
                size="sm"
                disabled={edit.locked}
                onClick={() => {
                  setActionError('')
                  p.clearEditError()
                  edit.start(note)
                }}
              >
                <Pencil size={13} /> {t('编辑')}
              </Button>
            ) : null}
            <Button variant="ghost" size="sm" disabled={edit.locked} onClick={handleClose}>
              {t('关闭')}
            </Button>
          </div>
        </div>
      }
    >
      <div className="note-modal">
        {p.viewNotice && p.viewNotice.id === id ? (
          <div className={cx('sv-banner', !p.viewNotice.matches && 'is-warn')} role="status">
            {p.viewNotice.matches ? t('已保存，符合当前视图筛选条件') : t('已保存但不在当前视图')}
          </div>
        ) : null}
        {visibleError ? <div className="alert" role="alert">{visibleError}</div> : null}
        {error ? (
          <div className="alert" role="alert">
            <div>{error}</div>
            <Button size="sm" variant="ghost" style={{ marginTop: 8 }} onClick={() => setReloadTick((v) => v + 1)}>
              {t('重试')}
            </Button>
          </div>
        ) : note ? (
          <>
            {note.archived ? (
              <div className="note-modal-status" role="status">
                <Archive size={13} /> {t('已归档 · 只读')}
              </div>
            ) : note.scope === 'project_only' ? (
              <div className="note-modal-status is-scope" role="status">
                <FolderKanban size={13} /> {t('项目资料 · 已从默认便签首页收起')}
              </div>
            ) : null}
            <NoteCard
              note={note}
              archivedMode={note.archived}
              edit={edit}
              activeTag={p.activeTag}
              onChangeScope={p.onChangeScope}
              onToggleDone={() => { void runFlag(p.onToggleDone) }}
              onTogglePin={() => { void runFlag(p.onTogglePin) }}
              onArchive={() => { void runFlag(p.onArchive) }}
              onRestore={() => { void runFlag(p.onRestore) }}
              onRemove={() => { void handleRemove() }}
              onCardDoubleClick={handleCardDoubleClick}
              onOpenAsset={(assetId) => {
                p.onOpenAsset(assetId)
                close()
              }}
              onTagClick={(name) => {
                p.onTagClick(name)
                close()
              }}
              onError={setActionError}
            />
          </>
        ) : (
          <div className="empty"><Spinner /></div>
        )}
      </div>
    </Modal>
  )
}
