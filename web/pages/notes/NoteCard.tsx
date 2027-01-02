import { Relations } from '../../components/Relations'
import { useEffect, useRef, useState } from 'react'
import type { MouseEvent } from 'react'
import { Pin, PinOff, Pencil, Trash2, Check, X, Link2, Circle, CheckCircle2, Archive, RotateCcw, Paperclip, Copy, FolderInput, Globe, FolderKanban, AlertTriangle, Eye, EyeOff } from 'lucide-react'
import { cx, type Note } from '../../lib/api'
import { copyText } from '../../lib/clipboard'
import { relativeTime, fullTime } from '../../lib/format'
import { Button, TagChip } from '../../components/ui'
import { Markdown } from '../../components/Markdown'
import { KindIcon } from '../../components/KindIcon'
import type { useNoteEdit } from './useNoteEdit'
import { UploadTray } from './UploadTray'
import { notePreviewLabels, t } from '../../lib/i18n'
import { noteHeading, noteSummary, shouldMaskNotePreview } from '../../../shared/note-preview'

export type NoteCardProps = {
  id?: string
  focused?: boolean
  hideEditor?: boolean
  note: Note
  archivedMode: boolean
  edit: ReturnType<typeof useNoteEdit>
  activeTag: string | null
  selectable?: boolean
  selected?: boolean
  onToggleSelect?: () => void
  onChangeScope?: (note: Note, nextScope: 'normal' | 'project_only') => void
  onToggleDone: () => void | Promise<unknown>
  onTogglePin: () => void | Promise<unknown>
  onArchive: () => void | Promise<unknown>
  onRestore: () => void | Promise<unknown>
  onRemove: () => void | Promise<unknown>
  onCardDoubleClick: (e: MouseEvent<HTMLElement>) => void
  onOpenAsset: (id: number) => void
  onTagClick: (name: string) => void
  /** 出错时冒到页面顶部的异常栈（图片上传失败走这里） */
  onError: (msg: string) => void
}

/** 单张便签卡片。所有状态由 NotesPage 持有，这里只负责渲染与回调。 */
export function NoteCard(p: NoteCardProps) {
  const n = p.note
  const { edit } = p
  const { att, locked, conflict } = edit
  // 动作一律按记录真实状态渲染（n.archived），视图模式只决定只读展示；避免切换归档/普通请求返回前把活跃便签画成可永久删除。
  const archived = n.archived
  const readOnly = archived || p.archivedMode
  const editing = !p.hideEditor && edit.base?.id === n.id && !readOnly
  const [busy, setBusy] = useState(false)
  const [revealed, setRevealed] = useState(false)
  const previewLabels = notePreviewLabels()
  const heading = noteHeading(n.content, undefined, previewLabels)
  const maskByDefault = shouldMaskNotePreview(n.content, n.attachments?.length ?? 0)
  const masked = maskByDefault && !revealed && !editing
  const runAction = async (fn: () => void | Promise<unknown>) => {
    if (busy) return
    setBusy(true)
    try { await fn() } catch (e) { p.onError((e as Error)?.message || String(e)) } finally { setBusy(false) }
  }
  const isProjectOnly = n.scope === 'project_only'
  const activeProjectCount = (n.projects ?? []).filter((pr) => !pr.archived).length
  const isOrphanProjectOnly = !archived && isProjectOnly && activeProjectCount === 0
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const copySeq = useRef(0)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copyTimer.current !== null) clearTimeout(copyTimer.current)
    }
  }, [])
  async function handleCopy() {
    const seq = ++copySeq.current
    if (copyTimer.current !== null) {
      clearTimeout(copyTimer.current)
      copyTimer.current = null
    }
    const ok = await copyText(n.content)
    if (!mountedRef.current || seq !== copySeq.current) return
    if (!ok) {
      p.onError(t('复制失败，请手动选择文本'))
      return
    }
    setCopied(true)
    copyTimer.current = setTimeout(() => {
      copyTimer.current = null
      if (mountedRef.current && seq === copySeq.current) setCopied(false)
    }, 2000)
  }
  return (
    <article
      id={p.id}
      className={cx('note', n.pinned && 'pinned', n.done && 'done', isProjectOnly && !archived && 'is-project-only', archived && 'is-archived-note', p.selected && 'is-selected', p.focused && 'is-focused')}
      aria-busy={busy || undefined}
      onDoubleClick={readOnly ? undefined : p.onCardDoubleClick}
      title={archived ? t('已归档（只读）') : p.archivedMode ? t('当前视图只读') : n.done ? t('双击取消完成') : t('双击标记完成')}
    >
      <div className="note-head">
        {p.selectable && !readOnly ? (
          <input
            type="checkbox"
            className="note-select-box"
            checked={!!p.selected}
            aria-label={t('选择便签 #{id}', { id: n.id })}
            onChange={() => p.onToggleSelect?.()}
          />
        ) : null}
        {readOnly ? null : (
          <button
            className={cx('note-check', n.done && 'on')}
            title={n.done ? t('标记为未完成') : t('标记为已完成')}
            aria-label={n.done ? t('标记为未完成') : t('标记为已完成')}
            aria-pressed={n.done}
            onClick={p.onToggleDone}
            type="button"
          >
            {n.done ? <CheckCircle2 size={16} /> : <Circle size={16} />}
          </button>
        )}
        {n.pinned ? <Pin size={12} style={{ color: 'var(--accent)' }} /> : null}
        {(masked || !heading) ? (
          <span className="note-safe-title" title={t('安全标题：{title}', { title: heading || t('无标题') })}>
            #{n.id} · {heading || t('无标题')}
          </span>
        ) : null}
        <span title={fullTime(n.createdAt)}>{relativeTime(n.createdAt)}</span>
        {n.updatedAt !== n.createdAt ? <span className="muted">{t('· 已编辑')}</span> : null}
        {n.done ? <span className="done-pill">{t('已完成')}</span> : null}
        {!archived && isProjectOnly ? (
          <span className={cx('scope-pill', isOrphanProjectOnly && 'is-warn')} title={isOrphanProjectOnly ? t('未关联任何活跃项目，建议恢复全局显示或关联项目') : t('已从默认便签首页收起，仍在项目中活跃')}>
            {isOrphanProjectOnly ? <AlertTriangle size={10} /> : <FolderKanban size={10} />}
            {isOrphanProjectOnly ? t('项目资料 · 无活跃项目') : t('项目资料')}
          </span>
        ) : null}
        <div className="note-actions">
          <Button
            variant="ghost"
            size="sm"
            icon
            title={copied ? t('已复制') : t('复制正文')}
            aria-label={copied ? t('已复制') : t('复制正文')}
            onClick={handleCopy}
          >
            {copied ? <Check size={14} style={{ color: 'var(--accent)' }} /> : <Copy size={14} />}
          </Button>
          {archived ? (
            <>
              <Button variant="ghost" size="sm" icon title={t('恢复')} aria-label={t('恢复')} disabled={busy}
                onClick={() => void runAction(p.onRestore)}>
                <RotateCcw size={14} />
              </Button>
              <Button variant="danger" size="sm" icon title={t('永久删除')} aria-label={t('永久删除')} disabled={busy}
                onClick={() => void runAction(p.onRemove)}>
                <Trash2 size={14} />
              </Button>
            </>
          ) : (
            <>
              {p.onChangeScope ? (
                <Button
                  variant="ghost"
                  size="sm"
                  icon
                  title={isProjectOnly ? t('恢复全局显示') : t('收纳到项目（从默认便签隐藏）')}
                  aria-label={isProjectOnly ? t('恢复全局显示') : t('收纳到项目（从默认便签隐藏）')}
                  disabled={busy || editing || locked}
                  onClick={() => p.onChangeScope?.(n, isProjectOnly ? 'normal' : 'project_only')}
                >
                  {isProjectOnly ? <Globe size={14} /> : <FolderInput size={14} />}
                </Button>
              ) : null}
              <Button variant="ghost" size="sm" icon title={n.pinned ? t('取消置顶') : t('置顶')} aria-label={n.pinned ? t('取消置顶') : t('置顶')} disabled={busy} onClick={() => void runAction(p.onTogglePin)}>
                {n.pinned ? <PinOff size={14} /> : <Pin size={14} />}
              </Button>
              <Button variant="ghost" size="sm" icon title={t('编辑')} aria-label={t('编辑')} disabled={busy || editing || locked} onClick={() => edit.start(n)}>
                <Pencil size={14} />
              </Button>
              <Button variant="ghost" size="sm" icon title={t('归档')} aria-label={t('归档')} disabled={busy || editing} onClick={() => void runAction(p.onArchive)}>
                <Archive size={14} />
              </Button>
            </>
          )}
        </div>
      </div>

      {editing && edit.base ? (
        <div onDrop={att.onDrop} onDragOver={att.onDragOver} onDragLeave={att.onDragLeave}>
          {conflict && (
            <div className="note-conflict">
              <strong role="alert">{t('版本冲突，已保留本地草稿。')}</strong>
              <div>{t('请对比新版并在下方修改草稿，确认后再保存。')}</div>
              <div className="row">
                <Button size="sm" disabled={locked} onClick={edit.compare}>
                  {edit.reading ? t('读取中…') : t('保留草稿并刷新')}
                </Button>
                {conflict.latest && (
                  <Button size="sm" variant="ghost" disabled={locked} onClick={edit.adopt}>{t('采用服务端新版')}</Button>
                )}
              </div>
              {conflict.error && <div role="alert">{conflict.error}</div>}
              {conflict.latest && <>
                <strong>{t('服务端新版 v{version}', { version: conflict.latest.version })}</strong>
                <pre>{conflict.latest.content}</pre>
              </>}
              <strong>{t('本地草稿（基于 v{version}）', { version: edit.base.version })}</strong>
            </div>
          )}
          <textarea
            ref={edit.taRef}
            readOnly={locked}
            className="textarea"
            value={edit.text}
            autoFocus
            onChange={(e) => edit.setText(e.target.value)}
            onPaste={att.onPaste}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void edit.save() }
              if (e.key === 'Escape') {
                e.stopPropagation()
                e.nativeEvent.stopPropagation()
                edit.cancel()
              }
            }}
            style={{ minHeight: 90 }}
          />
          <UploadTray att={att} locked={locked} />
          <div className="row" style={{ marginTop: 8 }}>
            <Button size="sm" variant="primary" onClick={edit.save} disabled={!edit.canSave}>
              <Check size={13} /> {conflict ? t('确认保存草稿') : t('保存')}
            </Button>
            <Button size="sm" variant="ghost" onClick={edit.cancel} disabled={locked}><X size={13} /> {t('取消')}</Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={att.pickFiles}
              disabled={locked || att.busy > 0}
              title={t('插入文件（也可以直接粘贴或拖进来）')}
            >
              <Paperclip size={13} /> {att.busy > 0 ? t('上传中…') : t('附件')}
            </Button>
            <input
              ref={att.fileRef}
              type="file"
              multiple
              hidden
              onChange={att.onFileChange}
            />
            <span className="muted" style={{ fontSize: 11 }}>{t('Ctrl/⌘ + Enter 保存')}</span>
          </div>
        </div>
      ) : masked ? (
        <>
          <div className="note-body note-body-masked" data-masked="true">
            <div className="note-masked-summary">{noteSummary(n.content, undefined, previewLabels) || t('（无正文摘要）')}</div>
          </div>
          <div className="note-masked-actions">
            <span className="note-mask-badge">{t('已脱敏预览')}</span>
            <Button size="sm" variant="ghost" onClick={() => setRevealed(true)} aria-label={t('查看原文')}>
              <Eye size={13} /> {t('查看原文')}
            </Button>
          </div>
        </>
      ) : (
        <>
          <div className="note-body">
            <Markdown text={n.content} attachments={n.attachments} />
          </div>
          {maskByDefault ? (
            <div className="note-masked-actions">
              <Button size="sm" variant="ghost" onClick={() => setRevealed(false)} aria-label={t('收起原文')}>
                <EyeOff size={13} /> {t('收起原文')}
              </Button>
            </div>
          ) : null}
        </>
      )}

      {!editing && <Relations kind="note" id={n.id} />}
      {(n.asset || n.tags.length > 0 || (n.projects && n.projects.length > 0)) && (
        <div className="note-foot">
          {n.asset ? (
            <button className="note-asset" onClick={() => p.onOpenAsset(n.asset!.id)} title={t('打开关联资产')}>
              <KindIcon kind={n.asset.kind} size={12} />
              {n.asset.name}
              <Link2 size={11} />
            </button>
          ) : null}
          {(n.projects ?? []).map((pr) => (
            <span
              key={'p-' + pr.id}
              className={cx('note-proj-chip', pr.archived && 'is-archived')}
              title={pr.archived ? t('关联项目（已归档）') : t('已关联项目')}
            >
              <FolderKanban size={11} />
              #{pr.id} {pr.name}{pr.archived ? ` (${t('已归档')})` : ''}
            </span>
          ))}
          {n.tags.map((tg) => (
            <TagChip key={tg.id} name={'#' + tg.name} color={tg.color} onClick={() => p.onTagClick(tg.name)} active={p.activeTag === tg.name} />
          ))}
        </div>
      )}
    </article>
  )
}
