import { IncidentDesk } from './monitors/IncidentDesk'
import { SavedViewsBar } from '../components/SavedViewsBar'
import { useSavedView, ViewResultsPanel } from '../components/ViewResultsPanel'
import type { MonitorViewFilter, SavedViewDto } from '../../shared/views'
import { useEffect, useState } from 'react'
import { Activity, AlertTriangle, Plus } from 'lucide-react'
import type { MonitorSummary } from '../lib/api'
import { Button, Empty, Spinner } from '../components/ui'
import { MonitorDrawer } from '../components/MonitorDrawer'
import { useMonitors } from './monitors/useMonitors'
import { MonitorStats } from './monitors/MonitorStats'
import { MonitorFilters } from './monitors/MonitorFilters'
import { MonitorCard } from './monitors/MonitorCard'
import { MonitorTable } from './monitors/MonitorTable'
import { QuickLinks } from './monitors/QuickLinks'
import { KumaGuide } from './monitors/KumaGuide'
import { OutboundBadge } from './monitors/OutboundBadge'
import { t } from '../lib/i18n'

export function MonitorsPage({
  incidentTarget, onTargetDone,
  onSummary,
  relationMonitor, clearRelation, focusId = null,
  onFocusDone,
  onOpenAsset,
  initialView,
  onClearInitialView,
}: {
  incidentTarget?: { monitorId: number; id?: number }
  onTargetDone?: () => void
  onSummary?: (s: MonitorSummary) => void
  /** 要从异常通知跳过来的观测项 id */
  relationMonitor?: number; clearRelation?: () => void
  focusId?: number | null
  /** 定位+高亮做完后回调，让上层把 focusId 清掉 */
  onFocusDone?: () => void
  onOpenAsset?: (id: number) => void
  initialView?: SavedViewDto | null
  onClearInitialView?: () => void
}) {
  const M = useMonitors({ onSummary, focusId, onFocusDone })
  const [editView, setEditView] = useState<SavedViewDto | null>(null)
  const { savedView, setSavedView, syncView, revision, createdId, refreshView } = useSavedView()
  useEffect(() => {
    if (initialView) {
      setSavedView(initialView)
      onClearInitialView?.()
    }
  }, [initialView, onClearInitialView])

  const [creating, setCreating] = useState(false)
  // undefined 显示观测项，null 显示所有故障，数字限定到单项。
  const [scope, setScope] = useState<number | null>()
  useEffect(() => {
    if (relationMonitor) { M.setOpenId(relationMonitor); clearRelation?.() }
  }, [relationMonitor, clearRelation, M.setOpenId])
  const showIncidents = scope !== undefined && focusId === null
  useEffect(() => {
    if (focusId !== null) setScope(undefined)
    if (incidentTarget !== undefined) {
      M.setOpenId(null)
      setCreating(false)
      setScope(incidentTarget.monitorId)
      if (!incidentTarget.id) onTargetDone?.()
    }
  }, [incidentTarget, focusId, onTargetDone, M.setOpenId])
  const missing = M.all.filter(m => m.pushWatch?.state === 'missing')

  // 没配 Kuma（没给 KUMA_URL 也没有口令）：观测页只给引导卡，不摆统计条和筛选条——
  // 那些都是「有数据」才成立的东西，空着会让人以为坏了。其余七页不受影响。
  if (M.meta && !M.meta.configured) {
    return (
      <div className="page page-wide page-monitors">
        <KumaGuide url={M.meta.url} />
      </div>
    )
  }

  return (
    <div className="page page-wide page-monitors">
      <div className="seg-control incident-tabs" role="group" aria-label={t('观测视图')}>
        <button className={'seg-btn' + (!showIncidents ? ' active' : '')} aria-pressed={!showIncidents}
          onClick={() => setScope(undefined)}>{t('观测项')}</button>
        <button className={'seg-btn' + (showIncidents ? ' active' : '')} aria-pressed={showIncidents}
          onClick={() => setScope(null)}>{t('故障记录')}</button>
      </div>
      {showIncidents ? <IncidentDesk targetId={incidentTarget?.monitorId === scope ? incidentTarget?.id : undefined}
        onTargetDone={onTargetDone} key={scope ?? 'all'} monitorId={scope ?? undefined}
        names={new Map(M.all.map(m => [m.id, m.name]))} clear={() => setScope(null)} /> : <>
      <SavedViewsBar
        resourceKind="monitor"
        activeView={savedView}
        onSelectView={setSavedView}
        externalEditView={editView}
        onClearExternalEdit={() => setEditView(null)}
        onChanged={refreshView}
        getCurrentFilter={(): MonitorViewFilter => {
          const f: MonitorViewFilter = {}
          if (M.status === 'down') f.states = ['down', 'missing']
          else if (M.status === 'pending') f.states = ['pending', 'waiting_first']
          else if (M.status) f.states = [M.status as NonNullable<MonitorViewFilter['states']>[number]]
          if (M.group !== '') {
            const g = M.groups.find((gr) => gr.id === M.group)
            if (g?.name) f.groups = [g.name]
          }
          if (M.searchInput.trim()) f.q = M.searchInput.trim()
          return f
        }}
      />
      {savedView && <div className="sv-create">
        <Button variant="primary" size="sm" onClick={() => setCreating(true)}><Plus size={14} />{t('新建观测项')}</Button>
      </div>}
      {savedView ? (
        <ViewResultsPanel
          view={savedView}
          onViewUpdated={syncView}
          revision={revision}
          createdId={createdId}
          onEdit={() => setEditView(savedView)}
          onOpenItem={(item) => M.setOpenId(Number(item.id))}
        />
      ) : <>
      <MonitorStats
        summary={M.summary}
        status={M.status}
        onStatus={M.setStatus}
        badge={M.meta?.configured ? <OutboundBadge /> : null}
      />

      <MonitorFilters
        groups={M.groups}
        group={M.group}
        onGroup={M.setGroup}
        allCount={M.all.length}
        status={M.status}
        onStatus={M.setStatus}
        statusCounts={M.statusCounts}
        searchInput={M.searchInput}
        onSearchInput={M.setSearchInput}
        auto={M.auto}
        onToggleAuto={() => M.setAuto((v) => !v)}
        view={M.view}
        onView={M.setView}
        loading={M.loading}
        onCreate={() => setCreating(true)}
        onRefresh={() => M.load(true)}
        updatedAt={M.data?.updatedAt}
      />

      {missing.length > 0 && <div role="status" className="push-banner">
        <AlertTriangle size={16} />
        <strong>{t('{n} 项 Push 已断报', { n: missing.length })}</strong>
        {missing.map(m => <button key={m.id} className="chip" onClick={() => M.setOpenId(m.id)}>{m.name}</button>)}
      </div>}

      {M.error && M.data ? <div className="alert" style={{ marginTop: 14 }}>{M.error}</div> : null}

      <QuickLinks links={M.data?.quick ?? []} />

      {M.loading && !M.data ? (
        <div className="empty"><Spinner /></div>
      ) : !M.data ? (
        <Empty
          icon={<Activity size={22} />}
          title={t('读不到观测项')}
          text={M.error || t('Uptime Kuma 可能没在跑（默认 http://127.0.0.1:3001）。')}
          action={<Button size="sm" onClick={() => M.load(true)}>{t('重试')}</Button>}
        />
      ) : M.shown.length === 0 ? (
        <Empty
          icon={<Activity size={22} />}
          title={t('没有匹配的观测项')}
          text={M.all.length ? t('换个筛选条件试试。') : t('点击新建，添加 HTTP、端口或 Push 观测项。')}
          action={M.all.length ? <Button size="sm" onClick={M.clearFilters}>{t('清空筛选')}</Button> : null}
        />
      ) : M.view === 'grid' ? (
        <div className="asset-grid monitor-grid is-compact" style={{ marginTop: 14 }}>
          {M.shown.map((m) => <MonitorCard key={m.id} m={m} onOpen={() => M.setOpenId(m.id)} />)}
        </div>
      ) : (
        <MonitorTable shown={M.shown} onOpen={M.setOpenId} />
      )}
      </>}

      <MonitorDrawer
        creating={creating}
        id={M.openId}
        flavor={M.meta?.flavor ?? 'fork'}
        onClose={() => { setCreating(false); M.setOpenId(null) }}
        onChanged={id => { if (creating && !savedView) M.clearFilters(); void M.load(true); refreshView(id) }}
        onIncidents={id => { M.setOpenId(null); setScope(id) }}
        onOpenAsset={onOpenAsset}
      />
      </>}
    </div>
  )
}
