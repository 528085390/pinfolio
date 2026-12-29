import { createContext, useCallback, useContext, useEffect, useMemo, useState, type CSSProperties } from 'react'
import { Boxes, Pencil, Plus, Search, X } from 'lucide-react'
import { Button, Empty, Spinner } from '../components/ui'
import { cx } from '../lib/cx'
import { t } from '../lib/i18n'
import { api, type DeployRec, type ServerRec, type ServiceRec, type ServicesPayload } from '../lib/api'
import {
  filterServiceGroups,
  groupByServer,
  groupByService,
  monitorLabel,
  summaryOf,
  type ServiceGroup,
} from './services/model'
import { DeleteDialog, DeployDrawer, ServerDrawer, ServiceDrawer } from './services/drawers'
import { DeploymentDetails } from './services/DeploymentDetails'
import { ServiceCover, coverSpecOf } from './services/cover'

/**
 * 服务页：一张卡一个服务，整张卡就是它的封面，卡面只留居中名字 + 一行说明 + 右上悬停编辑铅笔；
 * 部署路径与端口复制保持在卡外 <details> 折叠行；头顶一排服务器标签当真筛选器。
 * 只登记部署关系，不做任何探测（心跳条那套在观测页）。
 */

/** 增删改的入口：这一页就是 data/services.json 的编辑器，所有按钮都从这里走 */
type OpsCtx = {
  addDeploy: (preset: { server?: string; service?: string }) => void
  editDeploy: (rec: DeployRec) => void
  editServer: (rec: ServerRec) => void
  editService: (rec: ServiceRec) => void
  delService: (rec: ServiceRec) => void
}

/** 删除确认框当前要删的那一条 */
type DelTarget =
  | { kind: 'server'; id: string }
  | { kind: 'service'; id: string }
  | { kind: 'deploy'; server: string; service: string }

/** 观测项显示名：页面从 data/services.json 的 monitors 表建一个查表函数，子组件用 context 取。 */
const MonNames = createContext<(id: number) => string>((id) => t('观测项 {id}', { id }))

/** 一张卡 = 一个服务：整张卡就是它的封面，名字居中，悬停才浮出一个小改字按钮 */
function ServiceCard({ g, ops }: { g: ServiceGroup; ops: OpsCtx }) {
  // 整块可点：有管理页就铺一层透明链接，没有就只是张图（改还是走悬停按钮）
  const openUrl = g.rows.map((r) => r.url).find((u) => !!u) ?? ''
  const cover = coverSpecOf(g.service)

  return (
    <article
      className="svc-tile"
      style={{ '--svc-tint': 'hsl(' + cover.hue + ' 62% 60%)' } as CSSProperties}
    >
      <ServiceCover svc={g.service} />
      <span className="svc-veil" aria-hidden="true" />
      <span className="svc-ops">
        <button type="button" className="svc-op" title={t('编辑「{name}」', { name: g.service.name })} onClick={() => ops.editService(g.service)}>
          <Pencil size={13} />
        </button>
      </span>
      {openUrl ? (
        <a
          className="svc-hit"
          href={openUrl}
          target="_blank"
          rel="noreferrer noopener"
          title={t('打开管理页：{url}', { url: openUrl })}
        >
          <span className="sr-only">{t('打开管理页：{url}', { url: openUrl })}</span>
        </a>
      ) : null}
      <div className="svc-head">
        <h3 className="svc-name" title={g.service.name}>
          {g.service.name}
        </h3>
        {g.service.summary ? (
          <p className="svc-sum" title={g.service.summary}>
            {g.service.summary}
          </p>
        ) : null}
      </div>
    </article>
  )
}

export function ServicesPage({ ledgerHost, clearHost, focusId, onFocusDone }: {
  ledgerHost?: string; clearHost?: () => void
  focusId?: string
  onFocusDone?: () => void
  /** 点观测标签 → 观测台定位那一项（保留接口签名以兼容 App 传参） */
  onOpenMonitor?: (id: number) => void
}) {
  const [q, setQ] = useState('')
  /** 头顶筛选的服务器 id；'all' = 全部 */
  const [srv, setSrv] = useState('all')
  const [data, setData] = useState<ServicesPayload | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  // 三个抽屉 + 一个删除确认框：这一页就是 data/services.json 的编辑器
  const [srvEdit, setSrvEdit] = useState<{ open: boolean; rec: ServerRec | null }>({ open: false, rec: null })
  const [svcEdit, setSvcEdit] = useState<{ open: boolean; rec: ServiceRec | null }>({ open: false, rec: null })
  useEffect(() => {
    if (ledgerHost && (data || error)) {
      const rec = data?.servers.find(s => s.id === ledgerHost)
      setSvcEdit({ open: false, rec: null })
      if (rec) setSrvEdit({ open: true, rec })
      clearHost?.()
    }
    if (!focusId || (!data && !error)) return
    const rec = data?.services.find(s => s.id === focusId)
    setSrvEdit({ open: false, rec: null })
    if (rec) setSvcEdit({ open: true, rec })
    onFocusDone?.()
  }, [focusId, data, error, onFocusDone, ledgerHost, clearHost])
  const [depEdit, setDepEdit] = useState<{
    open: boolean
    rec: DeployRec | null
    preset: { server?: string; service?: string } | null
  }>({ open: false, rec: null, preset: null })
  const [del, setDel] = useState<DelTarget | null>(null)

  // 数据只有一个来源：data/services.json（GET /api/services 每次热读）。进页面拉一次，改完刷新页面即生效。
  const load = useCallback(async () => {
    setLoading(true)
    try {
      setData(await api.services.get())
      setError('')
    } catch (e: any) {
      setError(String(e?.message || e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const srvRecs = useMemo(() => data?.servers ?? [], [data])
  const svcRecs = useMemo(() => data?.services ?? [], [data])
  const deploys = useMemo(() => data?.deploys ?? [], [data])
  // 观测项名字只来自这份文件的 monitors 表；这一页不探测任何东西
  const mon = useCallback((id: number) => monitorLabel(data?.monitors, id), [data])

  const sum = useMemo(() => summaryOf(srvRecs, svcRecs, deploys), [srvRecs, svcRecs, deploys])
  const byServer = useMemo(() => groupByServer(srvRecs, svcRecs, deploys), [srvRecs, svcRecs, deploys])
  const byService = useMemo(() => groupByService(svcRecs, srvRecs, deploys), [svcRecs, srvRecs, deploys])
  const services = useMemo(() => filterServiceGroups(byService, q), [byService, q])

  // 所有编辑入口：每个抽屉 / 确认框都只改自己的 state，保存时服务端回整份 payload 直接覆盖
  const ops = useMemo<OpsCtx>(
    () => ({
      addDeploy: (preset) => setDepEdit({ open: true, rec: null, preset }),
      editDeploy: (rec) => setDepEdit({ open: true, rec, preset: null }),
      editServer: (rec) => setSrvEdit({ open: true, rec }),
      editService: (rec) => setSvcEdit({ open: true, rec }),
      delService: (rec) => setDel({ kind: 'service', id: rec.id }),
    }),
    [],
  )

  // 删除确认框要显示什么、挡不挡（有部署挂在下面就不许删，先删部署）
  const delInfo = useMemo(() => {
    if (!del) return null
    if (del.kind === 'server') {
      const s = srvRecs.find((x) => x.id === del.id)
      if (!s) return null
      const on = deploys.filter((d) => d.server === del.id)
      return {
        title: t('删除服务器：{name}', { name: s.name }),
        need: s.id,
        warning: t('「{name}」会从 data/services.json 里删掉（写回前自动备份一份到 data/services-backups/）。', { name: s.name }),
        blockers: on.length
          ? on.map((d) => (svcRecs.find((x) => x.id === d.service)?.name ?? d.service) + ' · ' + d.path)
          : undefined,
        run: () => api.services.removeServer(s.id).then(setData),
      }
    }
    if (del.kind === 'service') {
      const v = svcRecs.find((x) => x.id === del.id)
      if (!v) return null
      const on = deploys.filter((d) => d.service === del.id)
      return {
        title: t('删除服务：{name}', { name: v.name }),
        need: v.id,
        warning: t('「{name}」会从 data/services.json 里删掉（写回前自动备份一份到 data/services-backups/）。', { name: v.name }),
        blockers: on.length
          ? on.map((d) => (srvRecs.find((x) => x.id === d.server)?.name ?? d.server) + ' · ' + d.path)
          : undefined,
        run: () => api.services.removeService(v.id).then(setData),
      }
    }
    const d = deploys.find((x) => x.server === del.server && x.service === del.service)
    const sName = srvRecs.find((x) => x.id === del.server)?.name ?? del.server
    const vName = svcRecs.find((x) => x.id === del.service)?.name ?? del.service
    return {
      title: t('删除部署：{name}', { name: vName }),
      need: del.server + ':' + del.service,
      warning: d
        ? t('把「{service}」从「{server}」上移除（{path}）。只删这条登记，不动服务器上的文件。', { service: vName, server: sName, path: d.path })
        : t('把「{service}」从「{server}」上移除。只删这条登记，不动服务器上的文件。', { service: vName, server: sName }),
      blockers: undefined,
      run: () => api.services.removeDeploy(del.server + ':' + del.service).then(setData),
    }
  }, [del, srvRecs, svcRecs, deploys])

  const matches = (g: ServiceGroup) => srv === 'all' || g.rows.some((r) => r.server === srv)
  const visibleServices = services.filter(matches)
  const shown = visibleServices.length
  const activeServer = srv === 'all' ? null : srvRecs.find((s) => s.id === srv) ?? null

  return (
    <MonNames.Provider value={mon}>
      <div className="page page-wide page-svc">
        <div className="svc-bar">
          <div className="filters svc-filters">
            <button
              type="button"
              className={cx('chip', srv === 'all' && 'active')}
              onClick={() => setSrv('all')}
            >
              {t('全部')}<span className="chip-count">{sum.services}</span>
            </button>
            {byServer.map((g) => (
              <button
                key={g.server.id}
                type="button"
                className={cx('chip', srv === g.server.id && 'active')}
                title={t('{vendor} · {ip} · {user}', { vendor: g.server.vendor, ip: g.server.ip, user: g.server.user })}
                onClick={() => setSrv(srv === g.server.id ? 'all' : g.server.id)}
              >
                {srv === g.server.id ? <span className="svc-chip-dot" aria-hidden="true" /> : null}
                {g.server.name}<span className="chip-count">{new Set(g.rows.map((r) => r.service)).size}</span>
              </button>
            ))}
            <span className="svc-bar-sep" aria-hidden="true" />
            <span className="svc-filter-count">
              {t('{s} 个服务 · {d} 条部署 · {n} 台服务器', { s: sum.services, d: sum.deploys, n: sum.servers })}
            </span>
          </div>

          <div className="svc-bar-actions">
            <div className="search-field">
              <span className="search-field-icon" aria-hidden="true"><Search size={13} /></span>
              <input
                className="input input-sm"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && q) {
                    e.stopPropagation()
                    setQ('')
                  }
                }}
                placeholder={t('搜服务 / 端口 / 机器')}
              />
              {q ? (
                <button
                  type="button"
                  className="search-field-clear"
                  aria-label={t('清除输入')}
                  title={t('清除输入')}
                  onClick={() => setQ('')}
                >
                  <X size={12} />
                </button>
              ) : null}
            </div>
            <Button size="sm" variant="primary" onClick={() => setSvcEdit({ open: true, rec: null })}>
              <Plus size={13} />
              {t('加服务')}
            </Button>
            <Button size="sm" onClick={() => setSrvEdit({ open: true, rec: null })}>
              <Plus size={13} />
              {t('加服务器')}
            </Button>
          </div>
        </div>

        {activeServer ? (
          <div className="svc-scope-bar">
            <span className="svc-scope-label">
              {t('当前筛选：{name}', { name: activeServer.name })}
            </span>
            {activeServer.vendor || activeServer.ip ? (
              <span className="svc-scope-meta">
                {[activeServer.vendor, activeServer.ip, activeServer.user].filter(Boolean).join(' · ')}
              </span>
            ) : null}
            <button type="button" className="svc-scope-reset" onClick={() => setSrv('all')}>
              {t('查看全部')}
            </button>
          </div>
        ) : null}

        {loading && !data ? (
          <p className="svc-loading">
            <Spinner /> {t('正在读服务清单…')}
          </p>
        ) : error ? (
          <Empty
            icon={<Boxes size={20} />}
            title={t('读不到服务清单')}
            text={error}
            action={<Button onClick={() => void load()}>{t('重试')}</Button>}
          />
        ) : !svcRecs.length && !deploys.length ? (
          <Empty
            icon={<Boxes size={20} />}
            title={t('还没有登记任何部署')}
            text={t('在 {file} 里按 services.example.json 的格式写：servers（哪几台机）、services（哪些服务）、deploys（谁部署在谁上面）。改完刷新页面即生效。', { file: data?.file || 'data/services.json' })}
            action={
              <div className="svc-empty-actions">
                <Button variant="primary" onClick={() => setSvcEdit({ open: true, rec: null })}>
                  <Plus size={14} /> {t('加服务')}
                </Button>
                <Button onClick={() => setSrvEdit({ open: true, rec: null })}>
                  <Plus size={14} /> {t('加服务器')}
                </Button>
                <Button variant="ghost" onClick={() => void load()}>{t('重新读取')}</Button>
              </div>
            }
          />
        ) : shown === 0 ? (
          <Empty
            icon={<Search size={20} />}
            title={t('没有匹配的服务')}
            text={q ? t('没找到「{q}」，换个关键词试试。', { q }) : t('当前服务器下还没有登记任何服务部署。')}
            action={
              q ? (
                <Button onClick={() => setQ('')}>{t('清空搜索')}</Button>
              ) : (
                <Button onClick={() => setSrv('all')}>{t('查看全部')}</Button>
              )
            }
          />
        ) : (
          <div className="svc-grid">
            {visibleServices.map((g) => (
              <div key={g.service.id} className="svc-item">
                <ServiceCard g={g} ops={ops} />
                <DeploymentDetails rows={g.rows.filter((r) => srv === 'all' || r.server === srv)} />
              </div>
            ))}
          </div>
        )}
      </div>

      <ServerDrawer
        open={srvEdit.open}
        editing={srvEdit.rec}
        monitors={data?.monitors}
        onClose={() => setSrvEdit({ open: false, rec: null })}
        onSaved={setData}
      />
      <ServiceDrawer
        open={svcEdit.open}
        editing={svcEdit.rec}
        onClose={() => setSvcEdit({ open: false, rec: null })}
        onSaved={setData}
      />
      <DeployDrawer
        open={depEdit.open}
        editing={depEdit.rec}
        preset={depEdit.preset}
        servers={srvRecs}
        services={svcRecs}
        monitors={data?.monitors}
        onClose={() => setDepEdit({ open: false, rec: null, preset: null })}
        onSaved={setData}
      />
      {delInfo ? (
        <DeleteDialog
          open
          title={delInfo.title}
          need={delInfo.need}
          warning={delInfo.warning}
          blockers={delInfo.blockers}
          onClose={() => setDel(null)}
          onConfirm={delInfo.run}
        />
      ) : null}
    </MonNames.Provider>
  )
}
