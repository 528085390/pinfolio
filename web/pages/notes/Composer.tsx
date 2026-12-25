import { Check, Paperclip, Pin, Plus, Tag as TagIcon } from 'lucide-react'
import { cx, type Tag } from '../../lib/api'
import { Button, Spinner } from '../../components/ui'
import { useComposer } from './useComposer'
import { useAttachmentUpload } from './useAttachmentUpload'
import { UploadTray } from './UploadTray'
import { t } from '../../lib/i18n'

/**
 * 顶部输入框 + 置顶 / 标签 / 图片三个 chip + 标签弹层。
 * 草稿与标签弹层的状态在 useComposer，附件上传在 useAttachmentUpload。
 */
export function Composer({ c, tags, onError }: {
  c: ReturnType<typeof useComposer>
  tags: Tag[]
  onError: (msg: string) => void
}) {
  const att = useAttachmentUpload({ value: c.draft, onChange: c.setDraft, taRef: c.taRef, onError })
  async function save() {
    const ok = await c.submit()
    if (ok) att.clear() // 便签保存成功，上传列表跟着清掉
  }
  return (
    <div className={cx('composer', (c.draft.trim().length > 0 || att.items.length > 0) && 'is-active')} onDrop={att.onDrop} onDragOver={att.onDragOver} onDragLeave={att.onDragLeave}>
      <textarea
        ref={c.taRef}
        value={c.draft}
        placeholder={t('记点什么…  用 #标签 自动归类，Ctrl/⌘ + Enter 保存；图片和文件都可以直接粘贴或拖进来')}
        onChange={(e) => c.setDraft(e.target.value)}
        onPaste={att.onPaste}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void save()
        }}
      />
      {att.dragging ? <div className="composer-drop">{t('松手就上传附件')}</div> : null}
      <UploadTray items={att.items} onRemove={att.remove} />
      <div className="composer-foot">
        <button
          className={cx('chip', c.draftPinned && 'active')}
          onClick={() => c.setDraftPinned((v) => !v)}
          type="button"
          title={t('置顶这条便签')}
        >
          <Pin size={12} /> {t('置顶')}
        </button>
        <div style={{ position: 'relative' }} ref={c.tagWrapRef}>
          <button
            ref={c.tagBtnRef}
            className={cx('chip', c.tagMenu && 'active')}
            onClick={c.openTagMenu}
            type="button"
            title={t('从已有标签里挑一个插进便签')}
          >
            <TagIcon size={12} /> {t('标签')}
          </button>
          {c.tagMenu ? (
            <div
              className={cx('tag-pop', c.tagPopPlacement.dir === 'down' && 'tag-pop-down')}
              style={{ maxHeight: c.tagPopPlacement.maxHeight }}
            >
              <div className="tag-pop-head">{t('点一下插进便签')}</div>
              <div className="tag-pop-list">
                {tags.length === 0 ? <span className="muted" style={{ fontSize: 12 }}>{t('还没有标签')}</span> : null}
                {tags.map((tg) => (
                  <button key={tg.id} className="chip" onClick={() => c.pickTag(tg.name)}>
                    #{tg.name}
                  </button>
                ))}
              </div>
              <button
                className="tag-pop-new"
                onClick={() => { c.closeTagMenu(); c.setNewTagOpen(true) }}
                type="button"
              >
                <Plus size={12} /> {t('新建标签…')}
              </button>
            </div>
          ) : null}
        </div>
        <button
          className={cx('chip', att.busy > 0 && 'active')}
          onClick={att.pickFiles}
          type="button"
          disabled={att.busy > 0}
          title={t('插入文件（也可以直接粘贴或拖进来）')}
        >
          <Paperclip size={12} /> {att.busy > 0 ? t('上传中…') : t('附件')}
        </button>
        <input
          ref={att.fileRef}
          type="file"
          multiple
          hidden
          onChange={att.onFileChange}
        />
        <span className="composer-hint">
          {t('也可以直接手打')} <code>#{t('标签')}</code>
        </span>
        <div className="grow" />
        <Button variant="primary" size="sm" onClick={() => void save()} disabled={!c.draft.trim() || c.saving}>
          {c.saving ? <Spinner /> : <Check size={14} />} {t('记下')}
        </Button>
      </div>
    </div>
  )
}
