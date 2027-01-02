import {
  Activity,
  AlertTriangle,
  Bookmark,
  Calendar,
  CheckCircle2,
  Clock,
  Flag,
  Folder,
  Inbox,
  List,
  Package,
  Star,
  Tag as TagIcon,
  Zap,
} from 'lucide-react'
import type {
  DashboardLayoutDto,
  SavedViewDto,
  ViewFilter,
  ViewFilterIssue,
  ViewIconKey,
  ViewResourceKind,
  ViewResultResponse,
  WidgetPresentation,
} from '../../shared/views'
import { request } from './api'
import { notePreviewLabels, t } from './i18n'
import { noteSummary } from '../../shared/note-preview'

export const VIEW_ICON_COMPONENTS: Record<ViewIconKey, typeof List> = {
  list: List,
  star: Star,
  clock: Clock,
  flag: Flag,
  tag: TagIcon,
  bookmark: Bookmark,
  folder: Folder,
  activity: Activity,
  inbox: Inbox,
  package: Package,
  check: CheckCircle2,
  calendar: Calendar,
  alert: AlertTriangle,
  zap: Zap,
}

export function resourceKindLabel(kind: ViewResourceKind): string {
  switch (kind) {
    case 'task': return t('任务')
    case 'note': return t('便签')
    case 'inbox': return t('收件箱')
    case 'asset': return t('资产')
    case 'monitor': return t('监控')
  }
}

export function sortLabel(sort: string): string {
  const map: Record<string, string> = {
    queue: t('队列优先级'),
    default: t('默认排序'),
    newest: t('最新创建'),
    updated_desc: t('最近更新'),
    due_asc: t('期限升序'),
    due_desc: t('期限降序'),
    submitted_desc: t('提交时间降序'),
    captured_desc: t('收录时间降序'),
    captured_asc: t('收录时间升序'),
    priority_desc: t('优先级降序'),
    status_updated_desc: t('状态与更新时间'),
    expires_asc: t('到期日升序'),
    expires_desc: t('到期日降序'),
    status_severity: t('故障优先'),
    name_asc: t('名称升序'),
    id_asc: t('编号升序'),
    id_desc: t('编号降序'),
  }
  return map[sort] ?? sort
}

export function datePresetLabel(preset: string): string {
  const map: Record<string, string> = {
    today: t('今天'),
    this_week: t('本周'),
    next7d: t('未来 7 日'),
    next30d: t('未来 30 日'),
    last7d: t('近 7 日'),
    last30d: t('近 30 日'),
    overdue: t('已逾期'),
    undated: t('无日期'),
    invalid: t('日期异常'),
  }
  return map[preset] ?? preset
}

export function monitorStateLabel(state: string): string {
  const map: Record<string, string> = {
    up: t('正常'),
    down: t('异常'),
    missing: t('断报'),
    pending: t('待定'),
    waiting_first: t('待首报'),
    paused: t('已暂停'),
    unknown: t('未知'),
  }
  return map[state] ?? state
}

export function issueLabel(issue: ViewFilterIssue): string {
  switch (issue.code) {
    case 'missing_tag': return t('引用的标签 #{id} 已删除', { id: issue.refId })
    case 'missing_project': return t('引用的项目 #{id} 已删除', { id: issue.refId })
    case 'archived_project': return t('项目「{name}」已归档，仍可查看其任务', { name: issue.label || '#' + issue.refId })
    case 'missing_agent': return t('引用的 Agent #{id} 已不存在', { id: issue.refId })
    case 'inactive_agent': return t('Agent「{name}」已停用或过期', { name: issue.label || '#' + issue.refId })
    case 'missing_asset': return t('引用的资产 #{id} 已删除', { id: issue.refId })
  }
}

export function formatWindowSummary(w: ViewResultResponse['resolvedWindow']): string {
  if (!w) return ''
  if (w.mode === 'relative' && w.preset) {
    const range = w.dateFrom && w.dateTo
      ? (w.dateFrom === w.dateTo ? w.dateFrom : `${w.dateFrom} ~ ${w.dateTo}`)
      : w.dateTo ? `<= ${w.dateTo}` : w.today
    return `${datePresetLabel(w.preset)} · ${range} (${w.timeZone})`
  }
  if (w.mode === 'fixed') {
    const range = [w.dateFrom || '…', w.dateTo || '…'].join(' ~ ')
    return `${t('固定日期')} · ${range}`
  }
  return ''
}

export const viewsApi = {
  list: (resourceKind?: ViewResourceKind, signal?: AbortSignal) =>
    request<{ items: SavedViewDto[] }>('/views' + (resourceKind ? '?resourceKind=' + resourceKind : ''), { signal }),
  get: (id: number, signal?: AbortSignal) =>
    request<SavedViewDto>('/views/' + id, { signal }),
  create: (input: {
    name: string
    icon?: ViewIconKey | null
    resourceKind: ViewResourceKind
    filter: ViewFilter
    sort: string
    pinned?: boolean
    favorite?: boolean
    position?: number
  }) => request<SavedViewDto>('/views', { method: 'POST', body: JSON.stringify(input) }),
  update: (id: number, patch: {
    version: number
    name?: string
    icon?: ViewIconKey | null
    filter?: ViewFilter
    sort?: string
    pinned?: boolean
    favorite?: boolean
    position?: number
  }) => request<SavedViewDto>('/views/' + id, { method: 'PATCH', body: JSON.stringify(patch) }),
  move: (view: SavedViewDto, neighbor: SavedViewDto, direction: 'before' | 'after') =>
    request<{ ok: true }>(`/views/${view.id}/move`, {
      method: 'POST',
      body: JSON.stringify({ version: view.version, neighborId: neighbor.id, neighborVersion: neighbor.version, direction }),
    }),
  duplicate: (id: number, name?: string) =>
    request<SavedViewDto>(`/views/${id}/duplicate`, {
      method: 'POST',
      body: JSON.stringify(name ? { name } : {}),
    }),
  remove: (id: number, version: number) =>
    request<{ ok: true }>(`/views/${id}?version=${version}`, { method: 'DELETE' }),
  preview: (input: {
    resourceKind: ViewResourceKind
    filter: ViewFilter
    sort: string
    limit?: number
  }, signal?: AbortSignal) =>
    request<Omit<ViewResultResponse, 'view'>>('/views/preview', {
      method: 'POST',
      body: JSON.stringify(input),
      signal,
    }),
  results: (id: number, opts: { checkId?: number; limit?: number; cursor?: string | null; signal?: AbortSignal } = {}) => {
    const params = new URLSearchParams()
    if (opts.checkId) params.set('checkId', String(opts.checkId))
    if (opts.limit) params.set('limit', String(opts.limit))
    if (opts.cursor) params.set('cursor', opts.cursor)
    const qs = params.toString()
    return request<ViewResultResponse>(`/views/${id}/results${qs ? '?' + qs : ''}`, { signal: opts.signal })
  },
  getLayout: (signal?: AbortSignal) =>
    request<DashboardLayoutDto>('/dashboard/layout', { signal }),
  putLayout: (input: {
    version: number
    widgets: Array<{ viewId: number; layoutOrder: number; presentation: WidgetPresentation; limit: number }>
  }) => request<DashboardLayoutDto>('/dashboard/layout', { method: 'PUT', body: JSON.stringify(input) }),
}

function scrollContainer(): HTMLElement | null {
  return typeof document === 'undefined' ? null : document.querySelector<HTMLElement>('.content')
}

export function saveScrollPos(key: string) {
  try {
    const el = scrollContainer()
    sessionStorage.setItem('pb-view-scroll:' + key, String(el ? el.scrollTop : (window.scrollY || 0)))
  } catch { /* ignore */ }
}

export function restoreScrollPos(key: string) {
  try {
    const raw = sessionStorage.getItem('pb-view-scroll:' + key)
    if (!raw) return
    const y = Number(raw)
    if (Number.isFinite(y) && y >= 0) {
      requestAnimationFrame(() => {
        const el = scrollContainer()
        if (el) el.scrollTop = y
        else window.scrollTo({ top: y, behavior: 'auto' })
      })
    }
  } catch { /* ignore */ }
}

export function viewItemLabel(kind: ViewResourceKind, item: Record<string, unknown>): {
  title: string
  meta: string
  badge?: string
  badgeTone?: string
} {
  switch (kind) {
    case 'task': {
      const due = item.dueAt
        ? new Date(String(item.dueAt)).toLocaleString()
        : item.dueDate ? String(item.dueDate) : t('无截止时间')
      const proj = item.projectName ? ` · ${item.projectName}` : ''
      const overdue = item.overdue ? ` · ${t('已逾期')}` : ''
      return {
        title: String(item.title ?? ''),
        meta: `#${item.id} · ${due}${proj}${overdue}`,
        badge: String(item.priority ?? 'normal'),
        badgeTone: item.priority === 'high' ? 'danger' : item.priority === 'low' ? 'muted' : 'accent',
      }
    }
    case 'note': {
      const tags = Array.isArray(item.tags)
        ? (item.tags as Array<{ name: string }>).map((tg) => '#' + tg.name).join(' ')
        : ''
      const title = String(item.title || '') || t('无标题')
      const summary = typeof item.summary === 'string' ? item.summary : noteSummary(String(item.content ?? ''), undefined, notePreviewLabels())
      return {
        title: title.slice(0, 100),
        meta: `#${item.id}${tags ? ' · ' + tags : ''}${summary && summary !== title ? ' · ' + summary : ''}`,
        badge: item.archived ? t('已归档') : item.done ? t('已完成') : item.pinned ? t('置顶') : undefined,
        badgeTone: item.archived ? 'muted' : item.done ? 'ok' : 'accent',
      }
    }
    case 'inbox': {
      const tags = Array.isArray(item.tags) ? (item.tags as string[]).map((tg) => '#' + tg).join(' ') : ''
      return {
        title: String(item.title ?? ''),
        meta: `#${item.id} · ${item.sourceType}${tags ? ' · ' + tags : ''}`,
        badge: String(item.status ?? ''),
        badgeTone: item.status === 'pending' ? 'accent' : item.status === 'converted' ? 'ok' : 'muted',
      }
    }
    case 'asset': {
      const due = item.expiresAt ? String(item.expiresAt) : t('无到期日')
      return {
        title: String(item.name ?? ''),
        meta: `#${item.id} · ${item.kind} · ${due}`,
        badge: String(item.status ?? ''),
        badgeTone: item.status === 'active' ? 'ok' : item.status === 'retired' ? 'muted' : 'warn',
      }
    }
    case 'monitor': {
      const ds = String(item.displayState ?? 'unknown')
      const ping = item.ping != null ? `${item.ping} ms` : ''
      return {
        title: String(item.name ?? ''),
        meta: `#${item.id}${item.group ? ' · ' + item.group : ''}${ping ? ' · ' + ping : ''}`,
        badge: monitorStateLabel(ds),
        badgeTone: ds === 'up' ? 'ok' : (ds === 'down' || ds === 'missing') ? 'danger' : (ds === 'pending' || ds === 'waiting_first') ? 'warn' : 'muted',
      }
    }
  }
}
