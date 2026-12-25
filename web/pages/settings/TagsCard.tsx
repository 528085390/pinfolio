import { Plus, Tags, Trash2 } from 'lucide-react'
import { Button, TagChip } from '../../components/ui'
import type { Tag } from '../../lib/api'
import { t } from '../../lib/i18n'
import type { SettingsState } from './useSettings'

export function TagsCard({ s, tags }: { s: SettingsState; tags: Tag[] }) {
  return (
    <div className="card sec-card set-card">
      <div className="set-card-head">
        <div className="section-title" style={{ margin: 0 }}>
          <Tags size={14} /> {t('标签')}
        </div>
        <span className="set-count-pill">{t('{n} 个标签', { n: tags.length })}</span>
      </div>

      {tags.length === 0 ? (
        <div className="set-empty-inline">{t('还没有标签。在便签里写 #标签 会自动创建。')}</div>
      ) : (
        <div className="set-tag-grid">
          {tags.map((tg) => (
            <span key={tg.id} className="set-tag-item">
              <TagChip name={'#' + tg.name} color={tg.color} />
              <span className="set-tag-stat">{tg.notes || 0}/{tg.assets || 0}</span>
              <Button variant="ghost" size="sm" icon title={t('删除标签')} onClick={() => s.removeTag(tg)}>
                <Trash2 size={12} />
              </Button>
            </span>
          ))}
        </div>
      )}

      <div className="set-zone">
        <div className="sec-label">{t('新建标签')}</div>
        <div className="row set-tag-add">
          <input className="input" style={{ maxWidth: 220 }} value={s.tagName} placeholder={t('新标签名')}
            onChange={(e) => s.setTagName(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') s.addTag() }} />
          <input type="color" className="set-color-pick" value={s.tagColor} onChange={(e) => s.setTagColor(e.target.value)}
            aria-label={t('颜色')} />
          <Button size="sm" onClick={s.addTag}><Plus size={14} /> {t('添加')}</Button>
        </div>
      </div>
    </div>
  )
}
