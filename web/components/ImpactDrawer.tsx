import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Network, X } from 'lucide-react'
import { api } from '../lib/api'
import { t, localeTag } from '../lib/i18n'
import { Spinner } from './ui'
import type { ImpactQuery, ImpactResult } from '../../server/contexts/services/domain/impact'

export const OpenImpact = createContext<(query: ImpactQuery) => void>(() => {})

export function ImpactButton({ kind, id, icon, label }: ImpactQuery & { icon?: boolean; label?: string }) {
  const open = useContext(OpenImpact)
  const title = label ?? t('查看影响')
  return <button type="button" className={icon ? 'hm-op' : 'impact-link'} title={title} aria-label={title}
    onClick={() => open({ kind, id })}>{icon ? <Network size={13} /> : title}</button>
}

function Signal({ status }: { status: 'healthy' | 'down' | 'unknown' }) {
  return <span className={'impact-signal ' + status}>
    {status === 'healthy' ? t('正常') : status === 'down' ? t('异常') : t('未知')}
  </span>
}

function warning(code: string) {
  switch (code) {
    case 'services_file_missing': return t('服务台账缺失或为空，无法判断影响。')
    case 'services_file_invalid': return t('服务台账无法读取或格式损坏，无法判断影响。')
    case 'target_not_found': return t('未找到查询目标，请核对标识。')
    default: return t('台账存在未解析项，结果可能不完整。')
  }
}

function diagnostic(code: string) {
  switch (code) {
    case 'invalid_section': return t('台账分区缺失或格式错误')
    case 'limit_exceeded': return t('条目超过解析上限')
    case 'invalid_row': return t('条目格式错误')
    case 'unknown_asset': return t('资产引用无效')
    case 'unknown_monitor': return t('观测引用无效')
    case 'invalid_monitors': return t('观测列表格式错误')
    case 'missing_id_or_name': return t('标识或名称缺失或无效')
    case 'duplicate_id': return t('标识重复')
    case 'unknown_host': return t('未匹配到指标主机')
    case 'missing_deploy_field': return t('缺少部署主机、服务或路径')
    case 'unknown_server': return t('台账服务器引用无效')
    case 'unknown_service': return t('服务引用无效')
    case 'duplicate_deployment': return t('部署键重复')
    default: return code
  }
}

type Jump = (query: ImpactQuery) => void

function Results({ data, jump }: { data: ImpactResult; jump: Jump }) {
  const { summary, deployments, alternatives, warnings, assets, unresolved } = data
  const groups = new Map<string, typeof deployments>()
  for (const d of deployments) {
    if (!groups.has(d.service)) groups.set(d.service, [])
    groups.get(d.service)!.push(d)
  }
  return <>
    <small>{t('缓存读取时间')} · {new Date(data.asOf).toLocaleString(localeTag())}</small>
    {warnings.length > 0 && <div role="alert" className="impact-warning">
      {warnings.map(w => <div key={w}>{warning(w)}</div>)}
    </div>}
    <div className="impact-stats">
      <div>{t('受影响服务')}<strong>{summary.affectedServices}</strong></div>
      <div>{t('单副本风险')}<strong>{summary.singleReplicaCount}</strong></div>
      <div>{t('状态未知')}<strong>{summary.unknownStatusCount}</strong></div>
    </div>
    {!deployments.length && !warnings.length && <p>{t('台账中没有关联部署。')}</p>}
    {alternatives.length > 0 && <small>{t('其他副本的健康信号仅供参考，不代表自动故障转移。')}</small>}
    {Array.from(groups, ([service, rows]) => <section key={service}>
      <button className="impact-link" onClick={() => jump({ kind: 'service', id: service })}>
        <strong>{rows[0].serviceName}</strong>
      </button>
      {rows.map(d => <div className="impact-row" key={d.key}>
        <div className="impact-line">
          <button className="impact-link" onClick={() => jump({ kind: 'host', id: d.server })}>{d.hostName}</button>
          <Signal status={d.status} />
          {d.noHealthyAlternative && <small>{d.singleReplica ? t('单副本风险') : t('无其他健康副本信号')}</small>}
        </div>
        <code>{d.path}{d.port && ' · ' + d.port}</code>
        <div className="impact-line">
          {d.monitorIds.map(id => <button className="impact-link" key={id}
            onClick={() => jump({ kind: 'monitor', id: String(id) })}>{t('观测项 {id}', { id })}</button>)}
          {assets.filter(a => d.assetIds.includes(a.id)).map(a => <button className="impact-link" key={'a' + a.id}
            onClick={() => jump({ kind: 'asset', id: String(a.id) })}>{a.name}</button>)}
        </div>
        {alternatives.filter(a => a.service === service && a.server !== d.server).map(a =>
          <div key={a.server} className="impact-line"><small>{t('其他副本')}</small>
            <button className="impact-link" onClick={() => jump({ kind: 'host', id: a.server })}>{a.hostName}</button>
            <Signal status={a.status} />
          </div>)}
      </div>)}
    </section>)}
    {unresolved.length > 0 && <details><summary>{t('台账诊断')} ({unresolved.length})</summary>
      {unresolved.map((issue, i) => <p key={i}>{diagnostic(issue.code)}<br /><code>{issue.location} · {issue.code} {issue.ref}</code></p>)}
    </details>}
  </>
}

export function ImpactDrawer({ query, close, jump }: { query: ImpactQuery; close: () => void; jump: Jump }) {
  const ref = useRef<HTMLDialogElement>(null)
  const [data, setData] = useState<ImpactResult>()
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  useLayoutEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  useEffect(() => {
    let active = true
    const controller = new AbortController()
    setData(undefined)
    setFailed(false)
    api.services.impact(query, controller.signal).then(result => {
      if (active) setData(result)
    }).catch(() => {
      if (active) setFailed(true)
    })
    return () => {
      active = false
      controller.abort()
    }
  }, [query, attempt])
  return <dialog ref={ref} className="impact" aria-labelledby="impact-title"
    onKeyDown={e => e.stopPropagation()} onCancel={close}
    onClick={e => { if (e.target === ref.current && e.clientX < ref.current!.getBoundingClientRect().left) close() }}>
    <header><strong id="impact-title">{t('查看影响')} · {data?.target?.name || query.id}</strong>
      <button className="btn btn-sm" aria-label={t('关闭')} onClick={close}><X size={16} /></button>
    </header>
    {failed ? <p role="alert">{t('影响查询失败。')} <button className="impact-link"
      onClick={() => { setFailed(false); setAttempt(n => n + 1) }}>{t('重试')}</button></p>
      : data ? <Results data={data} jump={jump} /> : <div className="empty"><Spinner /></div>}
  </dialog>
}
