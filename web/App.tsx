import { OpenResource } from './components/Relations'
import type { Resource } from '../shared/relations'
import type { RenewalFilter } from '../shared/renewals'
import type { MailTarget, SearchItem } from '../shared/search'
import type { SavedViewDto } from '../shared/views'
import { ImpactDrawer, OpenImpact } from './components/ImpactDrawer'
import type { ImpactQuery } from '../server/contexts/services/domain/impact'
import { Suspense, lazy, useCallback, useEffect, useState } from 'react'
import type { Attempt } from './pages/InboxPage'
import { InboxUploadStore } from './pages/inbox/useInboxUpload'
import { navigateProject } from './lib/router'
import type { ProjectAttempt } from './pages/ProjectCreate'
import { NotesPage } from './pages/NotesPage'
import { AssetsPage } from './pages/AssetsPage'
import type { RenewalTarget } from './pages/assets/RenewalDesk'
import { MonitorsPage } from './pages/MonitorsPage'
import { SettingsPage } from './pages/SettingsPage'
import { CommandPalette } from './components/CommandPalette'
import { AlertStack } from './components/AlertStack'
import { GlassDefs } from './components/GlassDefs'
import { DemoBanner } from './components/DemoBanner'
import { ErrorBoundary } from './components/ErrorBoundary'
import { Sidebar } from './app/Sidebar'
import { Topbar } from './app/Topbar'
import { useShell } from './app/useShell'
import { Spinner } from './components/ui'
import { t, useLocale } from './lib/i18n'
import { BASE } from './lib/base'
import { pathForPage } from './lib/paths'

const TodayPage = lazy(() => import('./pages/TodayPage'))
const TasksPage = lazy(() => import('./pages/TasksPage'))
const ProjectsPage = lazy(() => import('./pages/ProjectsPage'))
const CollabPage = lazy(() => import('./pages/CollabPage'))
const EventsPage = lazy(() => import('./pages/EventsPage'))
const InboxPage = lazy(() => import('./pages/InboxPage'))
const MailPage = lazy(() => import('./pages/MailPage').then((m) => ({ default: m.MailPage })))
const HostsPage = lazy(() => import('./pages/HostsPage').then((m) => ({ default: m.HostsPage })))
const ServicesPage = lazy(() => import('./pages/ServicesPage').then((m) => ({ default: m.ServicesPage })))
const BackupPage = lazy(() => import('./pages/BackupPage').then((m) => ({ default: m.BackupPage })))

// 组合层：外壳状态在 useShell，侧栏与顶栏是纯展示，页面按 URL 选。
export function App() {
  const s = useShell()
  // 仅当前登录界面持有，切页和关闭详情不会丢失尚未确认的请求与进行中的收件箱上传。
  const [inboxAttempts] = useState(() => new Map<string, Attempt>())
  const [inboxUploads] = useState(() => new InboxUploadStore())
  const [taskView, setTaskView] = useState<string>()
  const [taskExecution, setTaskExecution] = useState<string>()
  const [eventTarget, setEventTarget] = useState<{ id?: number }>()
  const [taskTarget, setTaskTarget] = useState<number>()
  const [inboxTarget, setInboxTarget] = useState<{ id?: number }>()
  const [projectAttempts] = useState(() => new Map<number, ProjectAttempt>())
  const [noteTarget, setNoteTarget] = useState<number>()
  const [mailTarget, setMailTarget] = useState<{ key: number; message: MailTarget }>()
  const [incidentTarget, setIncidentTarget] = useState<{ monitorId: number; id?: number }>()
  useEffect(() => {
    if (s.page !== 'tasks') { setTaskTarget(undefined); setTaskView(undefined); setTaskExecution(undefined) }
    if (s.page !== 'inbox') setInboxTarget(undefined)
    if (s.page !== 'events') setEventTarget(undefined)
    if (s.page !== 'notes') setNoteTarget(undefined)
    if (s.page !== 'mail') setMailTarget(undefined)
    if (s.page !== 'monitors') setIncidentTarget(undefined)
  }, [s.page])
  function openResult(hit: SearchItem) {
    switch (hit.kind) {
      case 'task':
        setTaskTarget(hit.id)
        return s.setPage('tasks')
      case 'inbox':
        setInboxTarget(hit)
        return s.setPage('inbox')
      case 'project':
        return navigateProject(hit.id)
      case 'asset': return s.openAsset(hit.id)
      case 'monitor': return s.openMonitor(hit.id)
      case 'service': return jump({ kind: 'service', id: hit.id })
      case 'incident':
        setIncidentTarget({ monitorId: hit.monitorId, id: hit.id })
        return s.openMonitor(null)
      case 'note':
        setNoteTarget(hit.id)
        return s.setPage('notes')
      case 'mail':
        setMailTarget(prev => ({ key: (prev?.key ?? 0) + 1, message: hit }))
        return s.setPage('mail')
    }
  }
  const clearIncidentTarget = useCallback(() => setIncidentTarget(undefined), [])
  const [impact, setImpact] = useState<ImpactQuery | null>(null)
  const [focus, setFocus] = useState<ImpactQuery | null>(null)
  const [ledgerHost, setLedgerHost] = useState<string>()
  const [relationMonitor, setRelationMonitor] = useState<number>()
  const [savedViewTarget, setSavedViewTarget] = useState<SavedViewDto | null>(null)
  const [renewalTarget, setRenewalTarget] = useState<RenewalTarget | null>(null)
  useEffect(() => {
    if (s.page !== 'assets') setRenewalTarget(null)
  }, [s.page])
  function openRenewals(bucket: RenewalFilter = 'next30') {
    setSavedViewTarget(null)
    setRenewalTarget(prev => ({ key: (prev?.key ?? 0) + 1, bucket }))
    s.setPage('assets')
    const url = pathForPage('assets', BASE) + '?renewals=' + encodeURIComponent(bucket)
    if (window.location.pathname + window.location.search !== url) {
      window.history.replaceState(null, '', url)
    }
  }
  function openSavedView(view: SavedViewDto) {
    setSavedViewTarget(view)
    if (view.resourceKind === 'task') s.setPage('tasks')
    else if (view.resourceKind === 'note') s.setPage('notes')
    else if (view.resourceKind === 'inbox') s.setPage('inbox')
    else if (view.resourceKind === 'asset') s.setPage('assets')
    else if (view.resourceKind === 'monitor') s.setPage('monitors')
  }
  function openSavedViewItem(view: SavedViewDto, item: Record<string, unknown>) {
    const id = Number(item.id)
    if (view.resourceKind === 'task') { setTaskTarget(id); s.setPage('tasks') }
    else if (view.resourceKind === 'note') { setNoteTarget(id); s.setPage('notes') }
    else if (view.resourceKind === 'inbox') { setInboxTarget({ id }); s.setPage('inbox') }
    else if (view.resourceKind === 'asset') { s.openAsset(id) }
    else if (view.resourceKind === 'monitor') { s.openMonitor(id) }
  }
  function openResource({ stableRef: { kind, id }, archived, ledgerOnly }: Resource) {
    const n = Number(id)
    switch (kind) {
      case 'note': setNoteTarget(n); return s.setPage('notes')
      case 'event': setEventTarget({ id: n }); return s.setPage('events')
      case 'task': setTaskTarget(n); return s.setPage('tasks')
      case 'inbox': setInboxTarget({ id: n }); return s.setPage('inbox')
      case 'project': return navigateProject(n)
      case 'asset': return s.openAsset(n)
      case 'monitor': setRelationMonitor(n); return s.openMonitor(n)
      case 'host':
        if (ledgerOnly) { setLedgerHost(String(id)); return s.setPage('services') }
        return jump({ kind, id: String(id) })
      case 'service': return jump({ kind, id: String(id) })
    }
  }
  function jump(query: ImpactQuery) {
    setImpact(null)
    if (query.kind === 'monitor') return s.openMonitor(Number(query.id))
    if (query.kind === 'asset') return s.openAsset(Number(query.id))
    setFocus(query)
    s.setPage(query.kind === 'host' ? 'hosts' : 'services')
  }
  // 语言切换的唯一订阅点：这里重渲染 → 整棵树跟着换文案（子组件不用各自订阅）
  useLocale()
  // 主题生效后由 useShell 的 effect 写到 <html data-theme>，这里只读一次决定图标
  const dark = document.documentElement.dataset.theme === 'dark'

  return (
    <ErrorBoundary scope="root">
    <OpenResource.Provider value={openResource}>
    <OpenImpact.Provider value={setImpact}>
    <div className="app">
      {impact && <ImpactDrawer query={impact} close={() => setImpact(null)} jump={jump} />}
      {/* 折射滤镜定义：0×0 的 SVG，absolute 定位，不参与布局；只渲染一次，不随状态重渲染 */}
      <GlassDefs />

      <Sidebar
        page={s.page}
        setPage={s.setPage}
        stats={s.stats}
        mailSum={s.mailSum}
        mon={s.mon}
        host={s.host}
        dark={dark}
        onToggleTheme={() => s.setTheme(dark ? 'light' : 'dark')}
      />

      <div className="main">
        {/* 演示站横幅：普通实例 useDemo() 是 null，不渲染也不占高度 */}
        <DemoBanner />
        <Topbar
          page={s.page}
          stats={s.stats}
          mailSum={s.mailSum}
          mon={s.mon}
          host={s.host}
          onOpenPalette={() => s.setPaletteOpen(true)}
        />

        <div className="content">
          {s.error ? <div className="alert" style={{ margin: '0 0 14px' }}>{t('接口出错：{msg}', { msg: s.error })}</div> : null}
          {/* 让草稿随登录会话存活。切页卸下便签 DOM，上传及离开保护继续工作。 */}
          {s.ready && <ErrorBoundary scope="page" resetKey={s.page}>
            <NotesPage active={s.page === 'notes'} focusId={noteTarget} onFocusDone={() => setNoteTarget(undefined)}
              initialView={savedViewTarget?.resourceKind === 'note' ? savedViewTarget : null}
              onClearInitialView={() => setSavedViewTarget(null)}
              tags={s.tags} refreshMeta={s.refreshMeta} applyScopeBatch={s.applyScopeBatch} onOpenAsset={s.openAsset}
              archivedCount={s.stats?.archived ?? 0}
              projectOnlyCount={s.stats?.notesProjectOnly ?? 0}
              projectOnlyOrphanCount={s.stats?.notesProjectOnlyOrphan ?? 0} />
          </ErrorBoundary>}
          {!s.ready ? (
            <div className="empty"><Spinner /></div>
          ) : (
            <ErrorBoundary scope="page" resetKey={s.page}>
            <Suspense fallback={<div className="empty"><Spinner /></div>}>
              {s.page === 'today' ? (
            <TodayPage attempts={inboxAttempts} uploads={inboxUploads} refreshMeta={s.refreshMeta} openAsset={s.openAsset}
              openRenewals={openRenewals}
              openTask={(id, view, execution) => {
                setTaskTarget(id)
                setTaskView(view)
                setTaskExecution(execution)
                s.setPage('tasks')
                if (id === undefined) {
                  const sp = new URLSearchParams()
                  if (execution) sp.set('execution', execution)
                  else if (view && view !== 'all') sp.set('view', view)
                  const qs = sp.toString()
                  const url = pathForPage('tasks', BASE) + (qs ? '?' + qs : '')
                  if (window.location.pathname + window.location.search !== url) {
                    window.history.replaceState(null, '', url)
                  }
                }
              }}
              openEvent={id => { setEventTarget({ id }); s.setPage('events') }}
              openNote={id => { setNoteTarget(id); s.setPage('notes') }}
              openView={openSavedView}
              openViewItem={openSavedViewItem}
              navigate={s.setPage} />
          ) : s.page === 'notes' ? null : s.page === 'inbox' ? (
            <InboxPage target={inboxTarget}
              initialView={savedViewTarget?.resourceKind === 'inbox' ? savedViewTarget : null}
              onClearInitialView={() => setSavedViewTarget(null)}
              openTask={id => { setTaskTarget(id); s.setPage('tasks') }} attempts={inboxAttempts} uploads={inboxUploads} refreshMeta={s.refreshMeta} openNote={id => { setNoteTarget(id); s.setPage('notes') }} />
          ) : s.page === 'tasks' ? (
            <TasksPage clearTarget={() => setTaskTarget(undefined)} initialView={taskView}
              initialExecution={taskExecution}
              initialSavedView={savedViewTarget?.resourceKind === 'task' ? savedViewTarget : null}
              onClearInitialSavedView={() => setSavedViewTarget(null)}
              target={taskTarget} openNote={id => { setNoteTarget(id); s.setPage('notes') }} />
          ) : s.page === 'projects' ? (
            <ProjectsPage attempts={projectAttempts} tags={s.tags} refreshMeta={s.refreshMeta} applyScopeBatch={s.applyScopeBatch} onJump={(kind, resourceId) => {
              if (kind === 'note') { setNoteTarget(Number(resourceId)); s.setPage('notes') }
              else if (kind === 'task') { setTaskTarget(Number(resourceId)); s.setPage('tasks') }
              else if (kind === 'asset') s.openAsset(Number(resourceId))
              else if (kind === 'monitor') s.openMonitor(Number(resourceId))
              else if (kind === 'service') jump({ kind: 'service', id: resourceId })
              else if (kind === 'host') jump({ kind: 'host', id: resourceId })
            }} />
          ) : s.page === 'collab' ? (
            <CollabPage openTask={id => { setTaskTarget(id); s.setPage('tasks') }} openNote={id => { setNoteTarget(id); s.setPage('notes') }} />
          ) : s.page === 'events' ? (
            <EventsPage focusId={eventTarget?.id} urgent={!!eventTarget} openTask={id => { setTaskTarget(id); s.setPage('tasks') }} openMonitor={id => s.openMonitor(id)} />
          ) : s.page === 'mail' ? (
            <MailPage key={mailTarget?.key} target={mailTarget?.message} onSummary={s.setMailSum} />
          ) : s.page === 'assets' ? (
            <AssetsPage
              tags={s.tags}
              fields={s.fields}
              stats={s.stats}
              refreshMeta={s.refreshMeta}
              openAssetId={s.openAssetId}
              setOpenAssetId={s.setOpenAssetId}
              initialView={savedViewTarget?.resourceKind === 'asset' ? savedViewTarget : null}
              onClearInitialView={() => setSavedViewTarget(null)}
              renewalTarget={renewalTarget}
            />
          ) : s.page === 'monitors' ? (
            <MonitorsPage relationMonitor={relationMonitor} clearRelation={() => setRelationMonitor(undefined)} incidentTarget={incidentTarget} onTargetDone={clearIncidentTarget}
              initialView={savedViewTarget?.resourceKind === 'monitor' ? savedViewTarget : null}
              onClearInitialView={() => setSavedViewTarget(null)}
              onSummary={s.setMon} focusId={s.focusMonitorId} onFocusDone={() => s.setFocusMonitorId(null)} onOpenAsset={s.openAsset} />
          ) : s.page === 'hosts' ? (
            <HostsPage focusId={focus?.kind === 'host' ? focus.id : undefined} onFocusDone={() => setFocus(null)} onSummary={s.setHost} onOpenAsset={s.openAsset} />
          ) : s.page === 'services' ? (
            <ServicesPage ledgerHost={ledgerHost} clearHost={() => setLedgerHost(undefined)} focusId={focus?.kind === 'service' ? focus.id : undefined} onFocusDone={() => setFocus(null)} onOpenMonitor={s.openMonitor} />
          ) : s.page === 'settings' ? (
            <SettingsPage
              tags={s.tags}
              fields={s.fields}
              stats={s.stats}
              refreshMeta={s.refreshMeta}
              theme={s.theme}
              setTheme={s.setTheme}
              style={s.style}
              setStyle={s.setStyle}
              refract={s.refract}
              setRefract={s.setRefract}
              wallpaper={s.wallpaper}
              setWallpaper={s.setWallpaper}
            />
          ) : (
            <BackupPage />
          )}
            </Suspense>
            </ErrorBoundary>
          )}
        </div>
      </div>

      <AlertStack onIncidents={id => {
        s.dismissAlert(id)
        s.openMonitor(null)
        setIncidentTarget({ monitorId: id })
      }} alerts={s.monitorAlerts} onDismiss={s.dismissAlert} onOpen={s.openMonitor} />

      {/* 每次打开都从空查询挂载，避免获焦后的异步重置吞掉首个输入。 */}
      {s.paletteOpen && <CommandPalette
        onResult={openResult}
        onClose={() => s.setPaletteOpen(false)}
        onNavigate={p => {
          if (p === 'newTask') { setTaskTarget(0); s.setPage('tasks') }
          else if (p === 'capture') { setInboxTarget({}); s.setPage('inbox') }
          else s.setPage(p)
        }}
        onOpenAsset={(id) => { s.setPage('assets'); s.setOpenAssetId(id) }}
      />}
    </div>
    </OpenImpact.Provider>
    </OpenResource.Provider>
    </ErrorBoundary>
  )
}

export default App
