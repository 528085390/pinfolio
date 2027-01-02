import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, Search, StickyNote, Mail, Package, Settings, Plus, Download, CornerDownLeft, Activity, Boxes, Server, FolderKanban, ListChecks, Inbox, CalendarDays } from 'lucide-react'
import { api, cx } from '../lib/api'
import type { SearchItem } from '../../shared/search'
import { taskState } from '../lib/workflow'
import { useSearch } from './command-palette/useSearch'
import { moveSel, paletteHint } from './command-palette/items'
import { t } from '../lib/i18n'

type Item = { key: string; label: string; sub?: string; group?: string; more?: boolean; busy?: boolean; icon: React.ReactNode; run: () => void }

function detail(hit: SearchItem) {
  if (hit.kind === 'mail') return t('账号 #{account} · {folder} · UID {uid}', { account: hit.accountId, folder: hit.folder, uid: hit.uid })
  if (hit.kind === 'incident') return hit.label || t('观测项 {id}', { id: hit.monitorId })
  const id = hit.exactId ? t({
    note: '便签 #{id}', asset: '资产 #{id}', service: '服务 #{id}', monitor: '观测项 #{id}',
    task: '任务 #{id}', inbox: '收件项 #{id}', project: '项目 #{id}',
  }[hit.kind], { id: hit.id }) : '#' + hit.id
  if (hit.kind === 'note') {
    const parts: string[] = [id]
    if (hit.noteScope === 'project_only') parts.push(t('项目资料'))
    if (hit.projects?.length) {
      parts.push(
        t('项目：{names}', {
          names: hit.projects.map((p) => `#${p.id} ${p.name}${p.archived ? ` (${t('已归档')})` : ''}`).join(t('、')),
        }),
      )
    }
    return parts.join(' · ')
  }
  if (hit.kind === 'task') return id + ' · ' + taskState(hit.status) +
    (hit.project ? ' · #' + hit.project.id + ' ' + hit.project.name : '')
  if (hit.kind === 'project') return id + ' · ' + (hit.archived ? t('已归档') : t('活跃'))
  if (hit.kind === 'inbox') {
    const states: Record<string,string> = { pending: t('待整理'), converted: t('已转换'), dismissed: t('已忽略') }
    return id + ' · ' + states[hit.status]
  }
  if (hit.exactId) return id
}

export function CommandPalette({ onClose, onNavigate, onOpenAsset, onResult }: {
  onResult: (item: SearchItem) => void
  onClose: () => void
  onNavigate: (page: 'notes' | 'mail' | 'assets' | 'monitors' | 'hosts' | 'services' | 'settings' | 'today' | 'newTask' | 'capture' | 'projects') => void
  onOpenAsset: (id: number | 'new') => void
}) {
  const [q, setQ] = useState('')
  const [sel, setSel] = useState(0)
  const [mail, setMail] = useState(false)
  const { groups, loading, failed, retry, loadMore } = useSearch(q.trim(), mail)
  const trigger = useRef<HTMLElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (document.activeElement === inputRef.current) return
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    inputRef.current?.focus()
  }, [])

  const items: Item[] = useMemo(() => {
    const out: Item[] = []
    if (!q.trim()) {
      out.push({ key: 'a1', label: t('新建便签'), sub: t('回到便签页，直接写'), icon: <StickyNote size={15} />, run: () => onNavigate('notes') })
      out.push({ key: 'today', label: t('今天'), icon: <CalendarDays size={15} />, run: () => onNavigate('today') })
      out.push({ key: 'task', label: t('新建任务'), icon: <ListChecks size={15} />, run: () => onNavigate('newTask') })
      out.push({ key: 'capture', label: t('收录'), icon: <Inbox size={15} />, run: () => onNavigate('capture') })
      out.push({ key: 'projects', label: t('项目空间'), icon: <FolderKanban size={15} />, run: () => onNavigate('projects') })
      out.push({ key: 'a2m', label: t('邮件'), sub: t('多邮箱合并收件箱（只读）'), icon: <Mail size={15} />, run: () => onNavigate('mail') })
      out.push({ key: 'a2', label: t('登记资产'), sub: t('打开资产登记表单'), icon: <Plus size={15} />, run: () => { onNavigate('assets'); onOpenAsset('new') } })
      out.push({ key: 'a3', label: t('观测台'), sub: t('看所有观测项的实时状态'), icon: <Activity size={15} />, run: () => onNavigate('monitors') })
      out.push({ key: 'a3h', label: t('主机'), sub: t('6 台服务器的 CPU / 内存 / 磁盘 / 服务'), icon: <Server size={15} />, run: () => onNavigate('hosts') })
      out.push({ key: 'a3s', label: t('服务'), sub: t('服务器 ↔ 服务的部署关系（不做探测）'), icon: <Boxes size={15} />, run: () => onNavigate('services') })
      out.push({ key: 'a4', label: t('设置'), sub: t('自定义字段 / 标签 / 主题'), icon: <Settings size={15} />, run: () => onNavigate('settings') })
      out.push({
        key: 'a5', label: t('导出 JSON 备份'), icon: <Download size={15} />, run: async () => {
          const data = await api.exportAll()
          const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
          const url = URL.createObjectURL(blob)
          const a = document.createElement('a')
          a.href = url
          a.download = 'pinboard-' + new Date().toISOString().slice(0, 10) + '.json'
          a.click()
          setTimeout(() => URL.revokeObjectURL(url), 1000)
        },
      })
      return out
    }
    const titles = { notes: t('便签'), assets: t('资产'), services: t('服务'), monitoring: t('观测台'),
      tasks: t('任务'), inbox: t('收件箱'), projects: t('项目空间'), mail: t('本地邮件') }
    const icons = { note: StickyNote, asset: Package, service: Boxes, monitor: Activity, incident: Activity,
      task: ListChecks, inbox: Inbox, project: FolderKanban, mail: Mail }
    const exact: Item[] = []
    for (const group of groups) {
      const title = titles[group.scope]
      let heading: string | undefined = title
      for (const hit of group.items) {
        const Icon = icons[hit.kind]
        const isMail = hit.kind === 'mail'
        const target = hit.exactId ? exact : out
        target.push({
          key: isMail ? JSON.stringify([hit.accountId, hit.folder, hit.uid]) : hit.kind + ':' + hit.id,
          group: hit.exactId ? undefined : heading,
          label: hit.kind === 'incident' ? t('故障记录 #{id}', { id: hit.id }) : hit.label || (isMail ? t('（无主题）') : title),
          sub: detail(hit),
          icon: <Icon size={15} />,
          run: () => onResult(hit),
        })
        if (!hit.exactId) heading = undefined
      }
      if (group.nextCursor) out.push({
        group: heading,
        key: 'more:' + group.scope, more: true, busy: group.more === 'loading',
        label: group.more === 'loading' ? t('搜索中…') : group.more === 'error'
          ? t('加载失败，重试加载{group}', { group: title }) : t('加载更多{group}', { group: title }),
        icon: <ChevronDown size={15} />, run: () => loadMore(group),
      })
    }
    if (exact.length) exact[0].group = t('精确匹配 ID')
    return [...exact, ...out]
  }, [q, groups, loadMore, onNavigate, onOpenAsset, onResult])

  useEffect(() => { setSel(0) }, [q, mail])

  function activate(item: Item) {
    if (item.busy) return
    item.run()
    if (item.more) inputRef.current?.focus()
    else onClose()
  }

  const hint = paletteHint(q, loading, items.length, failed)

  const closePalette = () => {
    onClose()
    trigger.current?.focus({ preventScroll: true })
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        closePalette()
        return
      }
      if (items.length && e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => moveSel(s, 1, items.length)) }
      if (items.length && e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => moveSel(s, -1, items.length)) }
      if (e.key === 'Enter' && !e.isComposing && e.target === inputRef.current) {
        e.preventDefault()
        const it = items[sel]
        if (it) activate(it)
        else if (failed) retry()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [items, sel, onClose, failed, retry])

  useEffect(() => {
    const el = listRef.current?.querySelector('[data-sel="1"]') as HTMLElement | null
    el?.scrollIntoView({ block: 'nearest' })
  }, [sel])

  return (
    <>
      <div className="overlay" onClick={closePalette} />
      <div className="palette-wrap" onClick={closePalette}>
      <div className="palette" onClick={(e) => e.stopPropagation()}>
        <div className="palette-input-row">
          <Search size={15} style={{ color: 'var(--muted)' }} />
          <input
            ref={inputRef}
            className="palette-input"
            maxLength={200}
            placeholder={t('搜索任务、收件箱、项目、便签等或执行命令…')}
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          <span className="kbd">Esc</span>
        </div>

        <label className="palette-mail">
          <input type="checkbox" checked={mail} onChange={e => setMail(e.target.checked)} />
          {t('包含本地邮件')}
        </label>
        <div className="palette-list" ref={listRef}>
          {loading ? <div className="palette-group">{t('搜索中…')}</div> : null}
          {hint.empty && <div className="palette-group">
            <span role="status">{hint.empty}</span>
            {failed && <button type="button" className="btn btn-sm btn-ghost" onClick={() => {
              retry()
              inputRef.current?.focus()
            }}>{t('重试')}</button>}
          </div>}
          {!q.trim() && hint.group ? <div className="palette-group">{hint.group}</div> : null}
          {items.map((it, i) => (
            <Fragment key={it.key}>
              {it.group && <div className="palette-group">{it.group}</div>}
              <button
                aria-disabled={it.busy}
                data-more={it.more || undefined}
                type="button"
                data-sel={i === sel ? '1' : '0'}
                className={cx('palette-item', i === sel && 'active')}
                onMouseEnter={() => setSel(i)}
                onClick={() => activate(it)}
              >
                <span className="palette-item-icon">{it.icon}</span>
                <span className="grow" style={{ minWidth: 0 }}>
                  <span className="palette-item-label">{it.label}</span>
                  {it.sub ? <span className="snippet">{it.sub}</span> : null}
                </span>
                {i === sel ? <CornerDownLeft size={13} style={{ color: 'var(--muted)', flex: 'none' }} /> : null}
              </button>
            </Fragment>
          ))}
        </div>

        <div className="palette-foot">
          <span className="palette-foot-tip"><span className="kbd">↑↓</span> {t('选择')}</span>
          <span className="palette-foot-tip"><span className="kbd">↵</span> {t('打开')}</span>
          <span className="palette-foot-tip"><span className="kbd">Esc</span> {t('关闭')}</span>
        </div>
      </div>
      </div>
    </>
  )
}
