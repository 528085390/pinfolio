import { useEffect, useRef, useState } from 'react'
import { CalendarDays, Ellipsis, X, Activity, Archive, BellRing, FolderKanban, ListChecks, Inbox, Boxes, LogOut, Mail as MailIcon, Moon, Package, Pin, Server, Settings, StickyNote, Sun, Users } from 'lucide-react'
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
  const [mobile, setMobile] = useState(() => matchMedia('(max-width: 560px)').matches)
  const dialog = useRef<HTMLDialogElement>(null)
  const more = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const media = matchMedia('(max-width: 560px)')
    const update = () => setMobile(media.matches)
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])
  useEffect(() => { dialog.current?.close() }, [page])

  function item(id: Page, Icon: typeof Pin, label: string, badge?: string | number, title = label) {
    return <button data-page={id} className={cx('nav-item', page === id && 'active')}
      aria-current={page === id ? 'page' : undefined} title={title} onClick={() => {
        dialog.current?.close()
        setPage(id)
      }}>
      <Icon size={17} /><span className="nav-label">{label}</span>
      {badge != null && <span className={cx('nav-badge', id === 'monitors' && mon && mon.down > 0 && 'is-alert')}>{badge}</span>}
    </button>
  }
  const secondary = <>
    {item('projects', FolderKanban, t('项目空间'))}
    {item('collab', Users, t('协作面板'))}
    {item('events', BellRing, t('事件中心'))}
    {item('mail', MailIcon, t('邮件'), mailSum?.unseen || '')}
    {item('assets', Package, t('资产'), stats?.assets, t('资产台账'))}
    <div className="nav-group-label">{t('运维观测')}</div>
    {item('monitors', Activity, t('观测'), mon ? mon.up + '/' + mon.total : '', t('观测台'))}
    {item('hosts', Server, t('主机'), host ? host.online + '/' + host.total : '', t('主机指标'))}
    {item('services', Boxes, t('服务'), undefined, t('服务器 ↔ 服务部署关系'))}
    <div className="nav-group-label">{t('系统')}</div>
    {item('backup', Archive, t('备份'))}
    {item('settings', Settings, t('设置'))}
  </>
  const secondaryActive = !['today', 'notes', 'inbox', 'tasks'].includes(page)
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
        {item('today', CalendarDays, t('今天'))}
        {item('notes', StickyNote, t('便签'), stats?.notes)}
        {item('inbox', Inbox, t('收件箱'))}
        {item('tasks', ListChecks, t('事务中心'))}
        {mobile ? <>
          <button ref={more} className={cx('nav-item', secondaryActive && 'active')} aria-haspopup="dialog"
            onClick={() => dialog.current?.showModal()}>
            <Ellipsis size={17} /><span className="nav-label">{t('更多')}</span>
          </button>
          <dialog className="nav-dialog" ref={dialog} aria-label={t('更多')} onClose={() => more.current?.focus()}>
            <header><strong>{t('更多')}</strong><button className="btn btn-ghost" aria-label={t('关闭')}
              onClick={() => dialog.current?.close()}><X size={18} /></button></header>
            <div className="nav-grid">{secondary}</div>
          </dialog>
        </> : <details className="nav-more" open>
          <summary>{t('更多')}</summary>{secondary}
        </details>}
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
