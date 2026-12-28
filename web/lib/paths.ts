/**
 * 页面与 URL 的对应关系。纯函数，放在这里是为了能单测 —— router.ts 里带着 React hooks。
 */

import { t } from './i18n'

export type Page = 'today' | 'notes' | 'tasks' | 'projects' | 'collab' | 'events' | 'inbox' | 'mail' | 'assets' | 'monitors' | 'hosts' | 'services' | 'backup' | 'settings'

/** 每个页面在地址栏里的规范路径。改这里等于改 URL 约定。 */
export const PATHS: Record<Page, string> = {
  today: '/today',
  notes: '/notes',
  tasks: '/tasks',
  projects: '/projects',
  collab: '/collab',
  events: '/events',
  inbox: '/inbox',
  mail: '/mail',
  assets: '/assets',
  monitors: '/monitors',
  hosts: '/hosts',
  services: '/services',
  backup: '/backup',
  settings: '/settings',
}

// 用 getter：调用方照旧写 TITLES[page]，取值时才知道当前语言（模块加载期就调 t() 会把语言冻住）
export const TITLES: Record<Page, string> = {
  get today() { return t('今天') },
  get notes() { return t('便签') },
  get tasks() { return t('事务中心') },
  get projects() { return t('项目空间') },
  get collab() { return t('协作面板') },
  get events() { return t('事件中心') },
  get inbox() { return t('收件箱') },
  get mail() { return t('邮件') },
  get assets() { return t('资产台账') },
  get monitors() { return t('观测台') },
  get hosts() { return t('主机') },
  get services() { return t('服务') },
  get backup() { return t('备份') },
  get settings() { return t('设置') },
}

export const HOME_KEY = 'pinboard-home'
export function readHome() {
  try { if (localStorage.getItem(HOME_KEY) === 'notes') return 'notes' } catch { /* 隐私模式 */ }
  return 'today'
}

/** 部署在子路径时（base = '/pinfolio/'），先剥掉前缀再匹配。 */
function stripBase(pathname: string, base: string): string {
  const b = base.replace(/\/+$/, '')
  if (!b) return pathname
  if (pathname === b) return '/'
  return pathname.startsWith(b + '/') ? pathname.slice(b.length) : pathname
}

export function pageFromPath(pathname: string, base = '', home: 'notes' | 'today' = 'today'): Page {
  const p = stripBase(pathname, base).replace(/\/+$/, '').toLowerCase()
  if (!p) return home
  return (Object.keys(PATHS) as Page[]).find(key => PATHS[key] === p) ?? 'notes'
}

export function pathForPage(page: Page, base = ''): string {
  return base.replace(/\/+$/, '') + PATHS[page]
}
