import { AudioLines, Check, CircleAlert, FileText, Film, Image as ImageIcon, X } from 'lucide-react'
import { cx } from '../../lib/api'
import { humanBytes, uploadPercent } from '../../lib/images'
import { t } from '../../lib/i18n'
import type { UploadItem, useAttachmentUpload } from './useAttachmentUpload'

/** 按粗分类挑图标（图片 / 视频 / 音频 / 其它文件） */
function Glyph({ kind }: { kind: UploadItem['kind'] }) {
  if (kind === 'image') return <ImageIcon size={16} />
  if (kind === 'video') return <Film size={16} />
  if (kind === 'audio') return <AudioLines size={16} />
  return <FileText size={16} />
}

/**
 * 上传队列：选/拖/粘文件后列在输入框下面，每条一行 ——
 * 图标 + 文件名 + 大小 + 进度条 + 百分比（传完 ✓ 已上传，失败红字写原因），右边一个 ✕ 取消/移除。
 * 数据来自 useAttachmentUpload 的 items；composer 与行内编辑框共用。
 */
export function UploadTray({ att, locked }: { att: ReturnType<typeof useAttachmentUpload>; locked: boolean }) {
  const { items, notice, busy } = att
  if (!items.length && !notice) return null
  return (<>
    <div className="upload-hint" role="status">
      {busy ? t('上传中，请等待完成后再保存。') : items.some(it => it.status === 'error')
        ? t('请重试或移除失败项。继续保存需确认放弃失败项。')
        : notice === 'canceled' ? t('已取消上传。未引用附件将在 7 天后回收。')
        : notice === 'removed' ? t('已移出列表，正文中的附件引用仍保留。未引用附件将在 7 天后回收。')
        : t('保存后清空上传列表，正文中的引用会保留。未引用附件将在 7 天后回收。')}
    </div>
    <div className="upload-tray" role="list" aria-label={t('上传列表')}>
      {items.map((it) => {
        const active = it.status === 'queued' || it.status === 'uploading'
        const pct = it.status === 'done' ? 100 : uploadPercent(it.loaded, it.size)
        return (
          <div key={it.key} className={cx('upload-item', 'is-' + it.status)} role="listitem">
            <span className="upload-glyph"><Glyph kind={it.kind} /></span>
            <div className="upload-body">
              <div className="upload-top">
                <span className="upload-name" title={it.name}>{it.name}</span>
                <span className="upload-size">{humanBytes(it.size)}</span>
                <span className="upload-state">
                  {it.status === 'queued' ? t('排队中')
                    : it.status === 'uploading' ? pct + '%'
                      : it.status === 'done' ? (<><Check size={12} /> {t('已上传')}</>)
                        : (<><CircleAlert size={12} /> {t('失败')}</>)}
                </span>
                {it.status !== 'error' && <button
                  className="upload-x"
                  type="button"
                  title={active ? t('取消上传') : t('移除')}
                  aria-label={active ? t('取消上传') : t('移除')}
                  disabled={locked}
                  onClick={() => att.remove(it.key)}
                >
                  <X size={12} />
                </button>}
              </div>
              {active ? (
                <div className="upload-bar" aria-hidden="true"><i style={{ width: pct + '%' }} /></div>
              ) : null}
              {it.status === 'error' && <div className="upload-err">
                {it.error}
                <button type="button" className="chip" disabled={locked} onClick={() => att.retry(it.key)}>{t('重试')}</button>
                <button type="button" className="chip" disabled={locked} onClick={() => att.remove(it.key)}>{t('移除')}</button>
              </div>}
            </div>
          </div>
        )
      })}
    </div>
  </>)
}
