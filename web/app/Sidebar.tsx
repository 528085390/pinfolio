import { Activity, Archive, BellRing, FolderKanban, ListChecks, Inbox, Boxes, LogOut, Mail as MailIcon, Moon, Package, Pin, Server, Settings, StickyNote, Sun, Users } from 'lucide-react'
import { cx, type HostSummary, type MonitorSummary, type Stats } from '../lib/api'
import { API_BASE } from '../lib/api/http'
import { Button } from '../components/ui'
import { t } from '../lib/i18n'
import type { Page } from '../lib/router'
import type { MailSummary } from './titles'

export function Sidebar({ page, setPage, stats, mailSum, mon, host, dark, onToggleTheme }: {
  page: Page
  setPage: (p: Page) => void
  stats: Stats | null
  mailSum: MailSummary | null
  mon: MonitorSummary | null
  host: HostSummary | null
  dark: boolean
  onToggleTheme: () => void
}) {
  return (
    <aside className="sidebar">
      <div className="brand">
        <div className="brand-mark"><Pin size={16} /></div>
        <div className="brand-text">
          <div className="brand-name">pinfolio</div>
          <div className="brand-sub">notes · assets · monitors</div>
        </div>
      </div>

      <nav className="nav" aria-label={t('主导航')}>
        <div className="nav-group-label">{t('工作区')}</div>
        <button data-page="notes" className={cx('nav-item', page === 'notes' && 'active')} aria-current={page === 'notes' ? 'page' : undefined} onClick={() => setPage('notes')} title={t('便签')}>
          <StickyNote size={17} />
          <span className="nav-label">{t('便签')}</span>
          <span className="nav-badge">{stats?.notes ?? ''}</span>
        </button>
        <button className={cx('nav-item', page === 'mail' && 'active')} aria-current={page === 'mail' ? 'page' : undefined} onClick={() => setPage('mail')} title={t('邮件')}>
          <MailIcon size={17} />
          <span className="nav-label">{t('邮件')}</span>
          <span className="nav-badge">{mailSum?.unseen || ''}</span>
        </button>
        <button data-page="inbox" className={cx('nav-item', page === 'inbox' && 'active')} aria-current={page === 'inbox' ? 'page' : undefined} onClick={() => setPage('inbox')} title={t('收件箱')}>
          <Inbox size={17} />
          <span className="nav-label">{t('收件箱')}</span>
        </button>
        <button data-page="tasks" className={cx('nav-item', page === 'tasks' && 'active')} aria-current={page === 'tasks' ? 'page' : undefined} onClick={() => setPage('tasks')} title={t('事务中心')}>
          <ListChecks size={17} />
          <span className="nav-label">{t('事务中心')}</span>
        </button>
        <button data-page="projects" className={cx('nav-item', page === 'projects' && 'active')} aria-current={page === 'projects' ? 'page' : undefined} onClick={() => setPage('projects')} title={t('项目空间')}>
          <FolderKanban size={17} />
          <span className="nav-label">{t('项目空间')}</span>
        </button>
        <button data-page="collab" className={cx('nav-item', page === 'collab' && 'active')} aria-current={page === 'collab' ? 'page' : undefined} onClick={() => setPage('collab')} title={t('协作面板')}>
          <Users size={17} />
          <span className="nav-label">{t('协作面板')}</span>
        </button>
        <button data-page="events" className={cx('nav-item', page === 'events' && 'active')} aria-current={page === 'events' ? 'page' : undefined} onClick={() => setPage('events')} title={t('事件中心')}>
          <BellRing size={17} />
          <span className="nav-label">{t('事件中心')}</span>
        </button>
        <button className={cx('nav-item', page === 'assets' && 'active')} aria-current={page === 'assets' ? 'page' : undefined} onClick={() => setPage('assets')} title={t('资产台账')}>
          <Package size={17} />
          <span className="nav-label">{t('资产')}</span>
          <span className="nav-badge">{stats?.assets ?? ''}</span>
        </button>

        <div className="nav-group-label">{t('运维观测')}</div>
        <button className={cx('nav-item', page === 'monitors' && 'active')} aria-current={page === 'monitors' ? 'page' : undefined} onClick={() => setPage('monitors')} title={t('观测台')}>
          <Activity size={17} />
          <span className="nav-label">{t('观测')}</span>
          <span className={cx('nav-badge', mon && mon.down > 0 && 'is-alert')}>{mon ? mon.up + '/' + mon.total : ''}</span>
        </button>
        <button className={cx('nav-item', page === 'hosts' && 'active')} aria-current={page === 'hosts' ? 'page' : undefined} onClick={() => setPage('hosts')} title={t('主机指标')}>
          <Server size={17} />
          <span className="nav-label">{t('主机')}</span>
          <span className="nav-badge">{host ? host.online + '/' + host.total : ''}</span>
        </button>
        <button className={cx('nav-item', page === 'services' && 'active')} aria-current={page === 'services' ? 'page' : undefined} onClick={() => setPage('services')} title={t('服务器 ↔ 服务部署关系')}>
          <Boxes size={17} />
          <span className="nav-label">{t('服务')}</span>
          <span className="nav-badge" />
        </button>

        <div className="nav-group-label">{t('系统')}</div>
        <button className={cx('nav-item', page === 'backup' && 'active')} aria-current={page === 'backup' ? 'page' : undefined} onClick={() => setPage('backup')} title={t('备份')}>
          <Archive size={17} />
          <span className="nav-label">{t('备份')}</span>
        </button>
        <button data-page="settings" className={cx('nav-item', page === 'settings' && 'active')} aria-current={page === 'settings' ? 'page' : undefined} onClick={() => setPage('settings')} title={t('设置')}>
          <Settings size={17} />
          <span className="nav-label">{t('设置')}</span>
        </button>
      </nav>

      <div className="grow" />

      <div className="sidebar-foot">
        <div className="side-stat" title={t('SQLite: data/pinboard.db')}>{t('数据只存在本机')}</div>
        <div className="side-actions">
          <Button variant="ghost" size="sm" icon title={t('切换深浅色')} aria-label={t('切换深浅色')} onClick={onToggleTheme}>
            {dark ? <Sun size={15} /> : <Moon size={15} />}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            icon
            title={t('退出登录')}
            aria-label={t('退出登录')}
            onClick={async () => {
              await fetch(API_BASE + '/auth/logout', { method: 'POST' })
              location.reload()
            }}
          >
            <LogOut size={15} />
          </Button>
        </div>
      </div>
    </aside>
  )
}
