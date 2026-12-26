import { Bell } from 'lucide-react'
import { useEffect, useState, type FormEvent } from 'react'
import { notificationEvents, type Channel, type Delivery } from '../../../shared/notifications'
import { request } from '../../lib/api/http'
import { t } from '../../lib/i18n'

type HistoryPage = { items: Delivery[]; nextCursor: number | null }
const base = '/notifications'
const defaults: Channel = { id: 0, kind: 'webhook', enabled: true,
  events: [...notificationEvents], gap: 30, retries: 3, timeout: 10 }

function eventLabel(event: Delivery['event']) {
  return { down: t('执行故障'), recovered: t('执行恢复'), missing: t('Push 断报'),
    reported: t('恢复上报'), test: t('测试发送') }[event]
}
function stateLabel(status: Delivery['status']) {
  return { pending: t('等待投递'), sending: t('投递中'), sent: t('投递成功'), failed: t('投递失败') }[status]
}

function ChannelForm({ initial, busy, save, cancel }: {
  initial: Channel; busy: boolean; save: (body: object) => void; cancel: () => void
}) {
  const [kind, setKind] = useState(initial.kind)
  const [showUrl, setShowUrl] = useState(false)
  const fields = kind === 'webhook' ? { url: t('Webhook 地址') } : {
    host: t('SMTP 主机（TLS 465）'), user: t('SMTP 用户名'), password: t('SMTP 密码'),
    from: t('发件地址'), to: t('收件地址'),
  }
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const data = new FormData(e.currentTarget)
    const target = Object.fromEntries(Object.keys(fields).map(k => [k, data.get(k)]))
    save({ kind, enabled: initial.enabled, events: data.getAll('events'),
      gap: Number(data.get('gap')), timeout: Number(data.get('timeout')), retries: Number(data.get('retries')),
      target: Object.values(target).some(Boolean) ? target : undefined })
  }
  return <form onSubmit={submit} className="set-zone set-stack" autoComplete="off">
    {!initial.id && <div className="row">
      {(['webhook','email'] as const).map(k => <button type="button" key={k}
        className={'chip' + (kind === k ? ' active' : '')} onClick={() => { setKind(k); setShowUrl(false) }}>
        {k === 'webhook' ? 'Webhook' : t('邮件告警')}</button>)}
    </div>}
    {!!initial.id && <span className="sec-hint">#{initial.id} · {t('目标信息全部留空可保留原配置，更换时请填全。')}</span>}
    <div className="notify-grid">
      {Object.entries(fields).map(([key,label]) => <div className="field" key={key}>
        <label className="field-label" htmlFor={'notify-' + key}>{label}</label>
        <div className="notify-input">
          <input className="input" id={'notify-' + key} name={key} required={!initial.id}
            type={key === 'password' || (key === 'url' && !showUrl)
              ? 'password' : key === 'from' || key === 'to' ? 'email' : 'text'} autoComplete="new-password" />
          {key === 'url' && <button type="button" className="btn btn-sm" aria-controls="notify-url"
            onClick={() => setShowUrl(v => !v)}>{showUrl ? t('隐藏地址') : t('显示地址')}</button>}
        </div>
      </div>)}
    </div>
    <div className="row">
      {notificationEvents.map(event => <label key={event}>
        <input type="checkbox" name="events" value={event} defaultChecked={initial.events.includes(event)} />
        {eventLabel(event)}
      </label>)}
    </div>
    <div className="notify-grid">
      {([['gap', t('最小间隔（秒）'), 0, 86400], ['retries', t('重试上限'), 0, 5],
        ['timeout', t('投递超时（秒）'), 1, 30]] as const).map(([key,label,min,max]) =>
        <label className="field" key={key}><span className="field-label">{label}</span>
          <input className="input" name={key} type="number" min={min} max={max} required defaultValue={initial[key]} />
        </label>)}
    </div>
    <div className="row">
      <button className="btn btn-primary" disabled={busy}>{t('保存')}</button>
      <button type="button" className="btn" onClick={cancel}>{t('取消')}</button>
    </div>
  </form>
}

export function NotificationsCard() {
  const [channels, setChannels] = useState<Channel[]>([])
  const [editing, edit] = useState<Channel | null>(null)
  const [history, setHistory] = useState<HistoryPage>()
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)

  async function load(cursor?: number) {
    const page = await request<HistoryPage>(base + '/deliveries' + (cursor ? '?cursor=' + cursor : ''))
    setHistory(prev => cursor && prev ? { ...page, items: [...prev.items, ...page.items] } : page)
  }
  async function perform(fn: () => Promise<void>) {
    setBusy(true)
    setMessage('')
    try { await fn() } catch (e) { setMessage((e as Error).message) }
    finally { setBusy(false) }
  }
  async function refresh() {
    setChannels(await request<Channel[]>(base))
    await load()
  }
  useEffect(() => { void perform(refresh) }, [])
  function change(path: string, method: string, body?: object) {
    void perform(async () => {
      await request(base + path, { method, body: JSON.stringify(body) })
      edit(null)
      await refresh()
      if (path.endsWith('/test')) setMessage(t('测试已排队，请刷新投递记录查看结果。'))
    })
  }

  return <div className="card sec-card set-card set-card-sensitive set-stack notify-card">
    <div className="set-card-head">
      <div className="section-title"><Bell size={14} /> {t('通知渠道')}</div>
      <button className="btn btn-sm" disabled={busy || !!editing} onClick={() => edit(defaults)}>{t('新建渠道')}</button>
    </div>
    <div className="sec-hint">{t('Webhook 建议使用 HTTPS，内网目标需显式加入白名单。邮件告警仅直连公网 IPv4，独立于只读邮箱。')}</div>
    {channels.map(c => <div className="set-zone" key={c.id}>
      <strong>#{c.id} · {c.kind === 'webhook' ? 'Webhook' : t('邮件告警')} · {c.enabled ? t('已启用') : t('已停用')}</strong>
      <p className="sec-hint">{c.events.map(eventLabel).join(' / ')}</p>
      <div className="row">
        <button className="btn btn-sm" disabled={busy || !!editing} onClick={() => edit(c)}>{t('编辑')}</button>
        <button className="btn btn-sm" disabled={busy || !!editing}
          onClick={() => change('/' + c.id, 'PATCH', { enabled: !c.enabled })}>{c.enabled ? t('停用') : t('启用')}</button>
        <button className="btn btn-sm" disabled={busy || !!editing || !c.enabled}
          onClick={() => change('/' + c.id + '/test', 'POST', {})}>{t('测试发送')}</button>
        <button className="btn btn-sm" disabled={busy || !!editing} onClick={() => {
          if (confirm(t('删除此渠道和全部相关投递记录？'))) change('/' + c.id, 'DELETE')
        }}>{t('删除')}</button>
      </div>
    </div>)}
    {editing && <ChannelForm initial={editing} busy={busy} cancel={() => edit(null)}
      save={body => change(editing.id ? '/' + editing.id : '', editing.id ? 'PUT' : 'POST', body)} />}
    {message && <div role="status" className="alert">{message}</div>}
    <div className="set-card-head">
      <strong>{t('投递记录')}</strong>
      <button className="btn btn-sm" disabled={busy} onClick={() => perform(refresh)}>{t('刷新')}</button>
    </div>
    {history?.items.length === 0 && <span className="sec-hint">{t('暂无投递记录')}</span>}
    {history?.items.map(d => <div className="row" key={d.id}>
      <span>#{d.channelId} · {eventLabel(d.event)} {d.monitorId && '#' + d.monitorId}</span>
      <strong>{stateLabel(d.status)}</strong>
      <span className="sec-hint">{t('尝试 {n} 次', { n: d.attempts })}
        {d.started ? ' · ' + new Date(d.started).toLocaleString() : ''}
        {d.lastError === 'timeout' ? ' · ' + t('超时') : d.lastError ? ' · ' + t('投递失败') : ''}
        {d.status === 'pending' && d.due > 0 ? ' · ' + t('下次重试') + ' ' + new Date(d.due).toLocaleString() : ''}
      </span>
    </div>)}
    {history?.nextCursor && <button className="btn btn-sm" disabled={busy}
      onClick={() => perform(() => load(history.nextCursor!))}>{t('加载更多')}</button>}
  </div>
}
