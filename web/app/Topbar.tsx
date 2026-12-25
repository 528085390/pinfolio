import { Search } from 'lucide-react'
import type { HostSummary, MonitorSummary, Stats } from '../lib/api'
import type { Page } from '../lib/router'
import { t } from '../lib/i18n'
import { pageSubtitle, pageTitle, type MailSummary } from './titles'

export function Topbar({ page, stats, mailSum, mon, host, onOpenPalette }: {
  page: Page
  stats: Stats | null
  mailSum: MailSummary | null
  mon: MonitorSummary | null
  host: HostSummary | null
  onOpenPalette: () => void
}) {
  return (
    <header className="topbar">
      <div className="topbar-meta">
        <div className="topbar-title">{pageTitle(page)}</div>
        <div className="topbar-sub">{pageSubtitle(page, { stats, mailSum, mon, host })}</div>
      </div>
      <div className="topbar-actions">
        <button
          type="button"
          className="topbar-search-btn"
          onClick={onOpenPalette}
          title={t('快速搜索 / 命令')}
          aria-label={t('快速搜索 / 命令')}
        >
          <Search size={13.5} />
          <span className="topbar-search-label">{t('搜索或跳转…')}</span>
          <span className="kbd">Ctrl K</span>
        </button>
      </div>
    </header>
  )
}
