import { useMemo, useState, useEffect } from 'react'
import { AlertTriangle, CheckCircle2, Plus, RefreshCw, Server, Terminal } from 'lucide-react'
import { Button, Empty, Spinner } from '../components/ui'
import { api, cx, type Host, type HostSummary, type HostsPayload } from '../lib/api'
import { useHosts } from './hosts/useHosts'
import { HostCard, ago } from './hosts/HostCard'
import { AddHostDrawer } from './hosts/AddHostDrawer'
import { DeleteHostModal } from './hosts/DeleteHostModal'
import { EditHostDrawer } from './hosts/EditHostDrawer'
import { OnboardModal } from './hosts/OnboardModal'
import { t } from '../lib/i18n'

type HostsPageProps = {
  focusId?: string
  onFocusDone?: () => void
  onSummary?: (s: HostSummary) => void
  onOpenAsset?: (id: number) => void
}

type HostFilter = 'all' | 'online' | 'issue' | 'paused'

export function HostsPage(props: HostsPageProps) {
  return <HostsPageReal {...props} />
}

function HostsPageReal({ onSummary, onOpenAsset, focusId, onFocusDone }: HostsPageProps) {
  const H = useHosts({ onSummary })
  const hosts = H.data?.hosts ?? []
  const online = H.summary.online
  const paused = H.summary.paused
  const issueCount = H.summary.stale
  const pollFailed = H.data?.pollFailed ?? []
  const polledSec = H.data?.polledAt ? Math.max(0, (Date.now() - new Date(H.data.polledAt).getTime()) / 1000) : null

  const [filter, setFilter] = useState<HostFilter>('all')
  const [addOpen, setAddOpen] = useState(false)
  const [delHost, setDelHost] = useState<Host | null>(null)
  const [editHost, setEditHost] = useState<Host | null>(null)
  useEffect(() => {
    if (!focusId || (!H.data && !H.error)) return
    const host = hosts.find(h => h.id === focusId)
    if (host) setEditHost(host)
    onFocusDone?.()
  }, [focusId, H.data, H.error, hosts, onFocusDone])
  const [busyId, setBusyId] = useState('')
  const [opErr, setOpErr] = useState('')
  const [onboardId, setOnboardId] = useState<string | null>(null)
  const [assets, setAssets] = useState<Array<{ id: number; name: string; custom?: any }>>([])

  useEffect(() => {
    let alive = true
    api.assets.list({}).then((list) => {
      if (alive && Array.isArray(list)) setAssets(list)
    }).catch(() => {})
    return () => { alive = false }
  }, [])

  const filteredHosts = useMemo(() => {
    if (filter === 'online') return hosts.filter((h) => !h.paused && h.online)
    if (filter === 'issue') return hosts.filter((h) => !h.paused && !h.online)
    if (filter === 'paused') return hosts.filter((h) => h.paused)
    return hosts
  }, [hosts, filter])

  // 当对应筛选分组清空时自动回落到全部，避免卡在空结果
  useEffect(() => {
    if (filter === 'issue' && issueCount === 0) setFilter('all')
    if (filter === 'paused' && paused === 0) setFilter('all')
  }, [filter, issueCount, paused])

  // 加完主机立刻弹接入指引；观测项没建成只提示，主机本身已经加好了
  const onAdded = (next: HostsPayload, id: string) => {
    H.apply(next)
    if (next.provision && !next.provision.ok) {
      setOpErr(t('主机加好了，但观测项没建成：{msg}', { msg: next.provision.error || t('未知错误') }))
    }
    setOnboardId(id)
  }

  const togglePause = async (h: Host) => {
    if (busyId) return
    setBusyId(h.id)
    setOpErr('')
    try {
      H.apply(await api.hosts.patch(h.id, { paused: !h.paused }))
    } catch (e: any) {
      setOpErr(String(e?.message || e))
    } finally {
      setBusyId('')
    }
  }

  const hasIncident = issueCount > 0 || pollFailed.length > 0
  const activeTotal = hosts.length - paused

  return (
    <div className="page page-wide page-hosts">
      {hosts.length > 0 ? (
        <>
          <div className={cx('host-posture', hasIncident ? 'is-incident' : 'is-healthy')}>
            <div className="host-posture-lead">
              {hasIncident ? (
                <AlertTriangle size={15} className="host-posture-ico is-bad" />
              ) : (
                <CheckCircle2 size={15} className="host-posture-ico is-ok" />
              )}
              <span className="host-posture-title">
                {hasIncident
                  ? issueCount > 0
                    ? t('{n} 台主机离线或未接入', { n: issueCount })
                    : t('{n} 台主机采集异常', { n: pollFailed.length })
                  : t('全部 {n} 台主机在线', { n: activeTotal })}
              </span>
              <span className="host-posture-sub">
                {online}/{hosts.length} {t('在线')}
                {paused ? ' · ' + t('{n} 台已暂停', { n: paused }) : ''}
                {H.data?.polledAt ? ' · ' + t('上次拉取 {ago}', { ago: ago(polledSec) }) : ''}
                {H.data?.samples ? ' · ' + t('{n} 个样本', { n: H.data.samples }) : ''}
              </span>
            </div>

            <div className="host-posture-right">
              {issueCount > 0 ? (
                <button
                  type="button"
                  className={cx('triage-pill is-danger', filter === 'issue' && 'active')}
                  onClick={() => setFilter((cur) => (cur === 'issue' ? 'all' : 'issue'))}
                >
                  {filter === 'issue' ? t('查看全部主机') : t('只看异常 ({n})', { n: issueCount })}
                </button>
              ) : null}
              <button
                type="button"
                className={cx('host-auto', H.auto && 'is-on')}
                onClick={() => H.setAuto((v) => !v)}
                title={t('每 60 秒自动刷新本页')}
              >
                <span className="host-auto-dot" />
                {t('自动刷新')}
              </button>
              <Button size="sm" onClick={() => H.load(true)} disabled={H.loading}>
                <RefreshCw size={13} className={cx(H.loading && 'spin')} /> {t('立即拉取')}
              </Button>
              <Button size="sm" variant="primary" onClick={() => setAddOpen(true)}>
                <Plus size={14} /> {t('添加主机')}
              </Button>
            </div>
          </div>

          <div className="filters host-filters">
            <button
              type="button"
              className={cx('chip', filter === 'all' && 'active')}
              onClick={() => setFilter('all')}
            >
              {t('全部')}<span className="chip-count">{hosts.length}</span>
            </button>
            <button
              type="button"
              className={cx('chip', filter === 'online' && 'active')}
              onClick={() => setFilter(filter === 'online' ? 'all' : 'online')}
            >
              <span className="chip-dot is-up" aria-hidden="true" />
              {t('在线')}<span className="chip-count">{online}</span>
            </button>
            {issueCount > 0 ? (
              <button
                type="button"
                className={cx('chip', filter === 'issue' && 'active')}
                onClick={() => setFilter(filter === 'issue' ? 'all' : 'issue')}
              >
                <span className="chip-dot is-down" aria-hidden="true" />
                {t('离线 / 未接入')}<span className="chip-count">{issueCount}</span>
              </button>
            ) : null}
            {paused > 0 ? (
              <button
                type="button"
                className={cx('chip', filter === 'paused' && 'active')}
                onClick={() => setFilter(filter === 'paused' ? 'all' : 'paused')}
              >
                <span className="chip-dot is-warn" aria-hidden="true" />
                {t('已暂停')}<span className="chip-count">{paused}</span>
              </button>
            ) : null}
            <span className="grow" />
            <span className="host-cadence">{t('每 1 分钟采集一次')}</span>
          </div>
        </>
      ) : null}

      {opErr ? <div className="alert" style={{ marginTop: 12 }}>{opErr}</div> : null}

      {pollFailed.length ? (
        <div className="alert" style={{ marginTop: 12 }}>
          {t('有 {n} 台没拉到：{list}', {
            n: pollFailed.length,
            list: pollFailed.map((f) => t('{id}（{error}）', { id: f.id, error: f.error })).join(t('、')),
          })}
        </div>
      ) : null}

      {H.loading && !H.data ? (
        <div className="empty"><Spinner /></div>
      ) : H.error && !H.data ? (
        <Empty
          icon={<Server size={22} />}
          title={t('读不到主机指标')}
          text={H.error}
          action={<Button size="sm" onClick={() => H.load(true)}>{t('重试')}</Button>}
        />
      ) : hosts.length === 0 ? (
        <Empty
          icon={<Server size={22} />}
          title={t('还没有主机')}
          text={t('登记一台服务器后会自动生成一条安装命令，在目标机器执行即可每分钟上报 CPU、内存、磁盘与网络指标。')}
          action={
            <div className="host-empty-actions">
              <Button size="sm" variant="primary" onClick={() => setAddOpen(true)}>
                <Plus size={14} /> {t('立即接入主机')}
              </Button>
              <Button size="sm" onClick={() => H.load(true)} disabled={H.loading}>
                <RefreshCw size={13} className={cx(H.loading && 'spin')} /> {t('刷新')}
              </Button>
            </div>
          }
        />
      ) : filteredHosts.length === 0 ? (
        <Empty
          icon={<Terminal size={20} />}
          title={t('当前筛选下没有主机')}
          text={t('切换回「全部」查看所有已登记的主机。')}
          action={<Button size="sm" onClick={() => setFilter('all')}>{t('查看全部主机')}</Button>}
        />
      ) : (
        <div className="host-grid">
          {filteredHosts.map((h) => (
            <HostCard
              key={h.id}
              h={h}
              busy={busyId === h.id}
              assets={assets}
              onOpenAsset={onOpenAsset}
              onTogglePause={togglePause}
              onDelete={setDelHost}
              onEdit={setEditHost}
              onOnboard={(host) => setOnboardId(host.id)}
            />
          ))}
        </div>
      )}

      <AddHostDrawer open={addOpen} onClose={() => setAddOpen(false)} onAdded={onAdded} />
      <EditHostDrawer host={editHost} onClose={() => setEditHost(null)} onSaved={H.apply} />
      <DeleteHostModal
        host={delHost}
        onClose={() => setDelHost(null)}
        onDeleted={(next) => {
          H.apply(next)
          if (next.monitorsFailed?.length) {
            setOpErr(t('主机删了，但观测项没删掉：{list}（去观测台手动删）', { list: next.monitorsFailed.join(t('、')) }))
          }
        }}
      />
      <OnboardModal hostId={onboardId} onClose={() => setOnboardId(null)} onRefreshed={H.apply} />
    </div>
  )
}
