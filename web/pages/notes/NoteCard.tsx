import { useEffect, useRef, useState } from 'react'
import type { MouseEvent } from 'react'
import { Pin, PinOff, Pencil, Trash2, Check, X, Link2, Circle, CheckCircle2, Archive, RotateCcw, Paperclip, Copy } from 'lucide-react'
import { cx, type Note } from '../../lib/api'
import { copyText } from '../../lib/clipboard'
import { relativeTime, fullTime } from '../../lib/format'
import { Button, TagChip } from '../../components/ui'
import { Markdown } from '../../components/Markdown'
import { KindIcon } from '../../components/KindIcon'
import { useAttachmentUpload } from './useAttachmentUpload'
import { UploadTray } from './UploadTray'
import { t } from '../../lib/i18n'

export type NoteCardProps = {
  note: Note
  archivedMode: boolean
  editing: boolean
  editText: string
  activeTag: string | null
  onEditText: (v: string) => void
  onStartEdit: () => void
  onCancelEdit: () => void
  onSaveEdit: () => void
  onToggleDone: () => void
  onTogglePin: () => void
  onArchive: () => void
  onRestore: () => void
  onRemove: () => void
  onCardDoubleClick: (e: MouseEvent<HTMLElement>) => void
  onOpenAsset: (id: number) => void
  onTagClick: (name: string) => void
  /** 出错时冒到页面顶部的异常栈（图片上传失败走这里） */
  onError: (msg: string) => void
}

/** 单张便签卡片。所有状态由 NotesPage 持有，这里只负责渲染与回调。 */
export function NoteCard(p: NoteCardProps) {
  const n = p.note
  const editRef = useRef<HTMLTextAreaElement | null>(null)
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const copySeq = useRef(0)
  const mountedRef = useRef(true)
  // 行内编辑也能贴图 / 拖图：改的是 p.editText，保存时随正文一起提交
  const att = useAttachmentUpload({ value: p.editText, onChange: p.onEditText, taRef: editRef, onError: p.onError })
  // 退出行内编辑（保存 / 取消）就把上传列表清掉
  useEffect(() => { if (!p.editing) att.clear() }, [p.editing])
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
      className={cx('note', n.pinned && 'pinned', n.done && 'done')}
      onDoubleClick={p.archivedMode ? undefined : p.onCardDoubleClick}
      title={p.archivedMode ? t('已归档（只读）') : n.done ? t('双击取消完成') : t('双击标记完成')}
    >
      <div className="note-head">
        {p.archivedMode ? null : (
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
        <span title={fullTime(n.createdAt)}>{relativeTime(n.createdAt)}</span>
        {n.updatedAt !== n.createdAt ? <span className="muted">{t('· 已编辑')}</span> : null}
        {n.done ? <span className="done-pill">{t('已完成')}</span> : null}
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
          {p.archivedMode ? (
            <>
              <Button variant="ghost" size="sm" icon title={t('恢复')} aria-label={t('恢复')} onClick={p.onRestore}>
                <RotateCcw size={14} />
              </Button>
              <Button variant="danger" size="sm" icon title={t('永久删除')} aria-label={t('永久删除')} onClick={p.onRemove}>
                <Trash2 size={14} />
              </Button>
            </>
          ) : (
            <>
              <Button variant="ghost" size="sm" icon title={n.pinned ? t('取消置顶') : t('置顶')} aria-label={n.pinned ? t('取消置顶') : t('置顶')} onClick={p.onTogglePin}>
                {n.pinned ? <PinOff size={14} /> : <Pin size={14} />}
              </Button>
              <Button variant="ghost" size="sm" icon title={t('编辑')} aria-label={t('编辑')} onClick={p.onStartEdit}>
                <Pencil size={14} />
              </Button>
              <Button variant="ghost" size="sm" icon title={t('归档')} aria-label={t('归档')} onClick={p.onArchive}>
                <Archive size={14} />
              </Button>
            </>
          )}
        </div>
      </div>

      {p.editing && !p.archivedMode ? (
        <div onDrop={att.onDrop} onDragOver={att.onDragOver} onDragLeave={att.onDragLeave}>
          <textarea
            ref={editRef}
            className="textarea"
            value={p.editText}
            autoFocus
            onChange={(e) => p.onEditText(e.target.value)}
            onPaste={att.onPaste}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) p.onSaveEdit()
              if (e.key === 'Escape') p.onCancelEdit()
            }}
            style={{ minHeight: 90 }}
          />
          <UploadTray items={att.items} onRemove={att.remove} />
          <div className="row" style={{ marginTop: 8 }}>
            <Button size="sm" variant="primary" onClick={p.onSaveEdit}><Check size={13} /> {t('保存')}</Button>
            <Button size="sm" variant="ghost" onClick={p.onCancelEdit}><X size={13} /> {t('取消')}</Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={att.pickFiles}
              disabled={att.busy > 0}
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
      ) : (
        <div className="note-body">
          <Markdown text={n.content} attachments={n.attachments} />
        </div>
      )}

      {(n.asset || n.tags.length > 0) && (
        <div className="note-foot">
          {n.asset ? (
            <button className="note-asset" onClick={() => p.onOpenAsset(n.asset!.id)} title={t('打开关联资产')}>
              <KindIcon kind={n.asset.kind} size={12} />
              {n.asset.name}
              <Link2 size={11} />
            </button>
          ) : null}
          {n.tags.map((tg) => (
            <TagChip key={tg.id} name={'#' + tg.name} color={tg.color} onClick={() => p.onTagClick(tg.name)} active={p.activeTag === tg.name} />
          ))}
        </div>
      )}
    </article>
  )
}
