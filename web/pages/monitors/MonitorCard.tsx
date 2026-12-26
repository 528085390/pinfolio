import { PushDeadline } from './PushDeadline'
import { Globe, Plug, Terminal, ExternalLink } from 'lucide-react'
import type { Monitor } from '../../lib/api'
import { cx } from '../../lib/cx'
import { relativeTime, fullTime } from '../../lib/format'
import { BeatStrip } from '../../components/BeatStrip'
import { monitorBucket } from '../../../shared/monitor-status'
import { shortGroup, shortName } from '../../lib/monitors'
import { pct, tone, typeLabel } from './status'
import { t } from '../../lib/i18n'

function TypeIcon({ type, size = 15 }: { type: string; size?: number }) {
  if (type === 'ssh') return <Terminal size={size} />
  if (type === 'port' || type === 'ping') return <Plug size={size} />
  return <Globe size={size} />
}

/** 卡片视图的一张观测项。id 必须是 `monitor-<id>`——异常通知跳转靠它 scrollIntoView + 加 .flash */
export function MonitorCard({ m, onOpen }: { m: Monitor; onOpen: () => void }) {
  const st = tone(m)
  const down = monitorBucket(m) === 'down' || st?.color === 'var(--danger)'
  const pillTone = !m.active ? '' : down ? 'is-down' : st?.color === 'var(--ok)' ? 'is-up' : st?.color === 'var(--warn)' ? 'is-warn' : ''
  const uptimeTone = m.uptime24 === null ? '' : m.uptime24 < 0.95 ? 'is-bad' : m.uptime24 < 0.99 ? 'is-warn' : 'is-ok'
  const note = (m.description || '').trim()
  const nameTitle = note || (m.link ? m.link.label : m.name)
  const nameCls = cx('asset-name', m.link && 'monitor-link', note && 'has-note')
  return (
    <div
      id={'monitor-' + m.id}
      className={cx('asset-card monitor-card is-compact', down && 'down', !m.active && 'paused')}
      onClick={onOpen}
      role="button"
      tabIndex={0}
      onKeyDown={(ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); onOpen() } }}
      title={t('点开看详情')}
    >
      <div className="asset-card-head">
        <div className="asset-icon"><TypeIcon type={m.type} /></div>
        <div className="grow">
          {m.link ? (
            <a
              className={nameCls}
              href={m.link.url}
              target="_blank"
              rel="noreferrer noopener"
              title={nameTitle}
              onClick={(ev) => ev.stopPropagation()}
            >
              {shortName(m)}
              <ExternalLink size={11} className="monitor-link-icon" />
            </a>
          ) : (
            <div className={nameCls} title={nameTitle}>{shortName(m)}</div>
          )}
          <div className="asset-sub" title={m.group}>
            <span className="monitor-machine">{shortGroup(m.group)}</span>
            <span className="monitor-type">{typeLabel(m.type)}</span>
          </div>
        </div>
        <span className={cx('status-pill', pillTone)}>
          <span className="status-dot" style={{ background: st ? st.color : 'var(--muted)' }} />
          {st ? st.label : t('无数据')}
        </span>
      </div>

      <div className="monitor-metrics">
        <div className="monitor-metric">
          <span className="monitor-metric-k">{t('响应')}</span>
          <span className="monitor-metric-v">{m.ping === null ? '—' : m.ping + ' ms'}</span>
        </div>
        <div className="monitor-metric">
          <span className="monitor-metric-k">24h</span>
          <span className={cx('monitor-metric-v', uptimeTone)}>{pct(m.uptime24)}</span>
        </div>
        <div className="monitor-metric">
          <span className="monitor-metric-k">{t('检查')}</span>
          <span className="monitor-metric-v" title={m.time ? fullTime(m.time) : undefined}>{m.time ? relativeTime(m.time) : '—'}</span>
        </div>
      </div>

      <PushDeadline m={m} />
      <BeatStrip
        cells={m.beats.map((b, i) => ({ status: b, tone: m.beatTones?.[i] ?? null }))}
        type={m.type}
        details={m.beatTimes && m.beatTimes.length > 0
          ? m.beats.map((_, i) => ({
              time: m.beatTimes?.[i] ?? null,
              msg: m.beatMsgs?.[i] ?? '',
              ping: m.beatPings?.[i] ?? null,
              outboundMode: m.beatOutboundModes?.[i] ?? null,
            }))
          : undefined}
        title={t('最近 {n} 次心跳', { n: m.beats.length })}
      />

      {m.showMsg && m.msg ? (
        <div className="monitor-note" title={m.msg}>
          <span className="monitor-note-label">{t('本次观测情况')}</span>
          <span className="monitor-note-text">{m.msg}</span>
        </div>
      ) : null}

      <div className="asset-foot">
        {/* 钉死的出站模式：follow（含老 bean 缺这个字段）时完全不渲染，免得每张卡都多一枚噪音标签。
            用独立的 .monitor-pin，别并进 .monitor-chip —— 那个是状态色块，混用会让人以为「钉死」是一种状态。 */}
        {m.outboundMode === 'direct' || m.outboundMode === 'proxy' ? (
          <span className="monitor-pin">{m.outboundMode === 'direct' ? t('钉：直连') : t('钉：代理')}</span>
        ) : null}
        {!m.active ? <span className="monitor-chip">{t('已暂停')}</span> : null}
        {m.downCount > 0 ? <span className="monitor-chip bad">{t('{n} 次异常', { n: m.downCount })}</span> : null}
        {m.msg && !m.showMsg ? <span className="monitor-msg" title={m.msg}>{m.msg}</span> : null}
      </div>
    </div>
  )
}
