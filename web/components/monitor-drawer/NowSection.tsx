import type { MonitorDetail } from '../../lib/api'
import { BeatStrip } from '../BeatStrip'
import { relativeTime, fullTime } from '../../lib/format'
import { toneOf, type MonitorFull } from './display'
import { t } from '../../lib/i18n'

/** 抽屉顶部：当前状态、最近一次消息、心跳色条。 */
export function NowSection({ detail, m }: { detail: Pick<MonitorDetail, 'beats' | 'latest'>; m: Pick<MonitorFull, 'active' | 'type'> }) {
  const latest = detail.latest || null
  const validTime = (time?: string | null) => time && Number.isFinite(Date.parse(time)) ? time : null
  const time = validTime(latest?.time)
  const tone = m.active && time ? toneOf(latest) : null
  return (
    <div className="monitor-drawer-now">
      <div className="monitor-drawer-now-head">
        <span className="status-pill">
          <span className="status-dot" style={{ background: tone ? tone.color : 'var(--muted)' }} />
          {!m.active ? t('已暂停') : tone ? tone.label : t('无数据')}
        </span>
        {latest?.ping !== null && latest?.ping !== undefined ? <span className="monitor-chip">{latest.ping} ms</span> : null}
        <span className="grow" />
        <span className="monitor-updated" title={time ? fullTime(time) : undefined}>
          {time ? relativeTime(time) : t('尚无记录')}
        </span>
      </div>
      {!m.active && <div className="field-hint">{t('观测已暂停，历史心跳不代表当前状态。')}</div>}
      {m.type === 'push' ? (
        <div className="field-hint">{t('Push 只接收外部上报，不主动探测。')}</div>
      ) : m.active && !latest ? (
        <div className="field-hint">{t('等待首次心跳，暂时无法判断状态。')}</div>
      ) : null}
      {latest?.msg ? <div className="monitor-drawer-msg">{latest.msg}</div> : null}
      <BeatStrip
        cells={(detail.beats || []).map((b) => ({ status: b.status, tone: b.tone }))}
        type={m.type}
        details={(detail.beats || []).map((b) => ({ time: validTime(b.time), msg: b.msg, ping: b.ping, outboundMode: b.outboundMode ?? null }))}
        title={t('最近 {n} 次心跳', { n: detail.beats.length })}
      />
    </div>
  )
}
