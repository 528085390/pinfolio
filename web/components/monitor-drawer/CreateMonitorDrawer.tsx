import { useEffect, useRef, useState } from 'react'
import { Activity, Plus } from 'lucide-react'
import { api } from '../../lib/api'
import type { MonitorInput } from '../../lib/api/monitors'
import { t } from '../../lib/i18n'
import { Button, Drawer, Field, Spinner } from '../ui'
import { PushCredentials, WatchSettings } from './PushSettings'
import { pinOf } from './form'

export function CreateMonitorDrawer({ onClose, onChanged }: { onClose: () => void; onChanged?: (createdId?: number) => void }) {
  const [type, setType] = useState<MonitorInput['type']>('http')
  const [form, setForm] = useState({
    name: '', group: '', url: '', hostname: '', port: '443', interval: '60', retryInterval: '5', outboundMode: 'follow',
  })
  const [watch, setWatch] = useState({ enabled: true, graceS: 60 })
  const [token, setToken] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [result, setResult] = useState<{ ok: boolean; text: string }>()
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [])

  const interval = Number(form.interval)
  const base = { name: form.name.trim(), group: form.group.trim(), interval }
  const active = { ...base, outboundMode: pinOf(form.outboundMode), retryInterval: Number(form.retryInterval) }
  const input: MonitorInput = type === 'push'
    ? { ...base, type, watchEnabled: watch.enabled, graceS: watch.graceS }
    : type === 'http' ? { ...active, type, url: form.url.trim() }
    : { ...active, type, hostname: form.hostname.trim(), port: Number(form.port) }

  function reset() {
    pending.current?.abort()
    setTesting(false)
    setResult(undefined)
    setError('')
  }
  function field(name: keyof typeof form) {
    return { name, value: form[name], className: 'input', onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
      reset()
      setForm({ ...form, [name]: e.target.value })
    } }
  }
  async function preview() {
    if (input.type === 'push') return
    reset()
    const controller = new AbortController()
    pending.current = controller
    setTesting(true)
    const start = performance.now()
    try {
      const r = await api.monitors.preview(input, controller.signal)
      if (!controller.signal.aborted) {
        const ms = r.ping ?? Math.round(performance.now() - start)
        setResult({ ok: r.ok, text: [r.ok ? t('成功') : t('失败'), r.msg, ms + ' ms', r.outbound.mode].join(' · ') })
      }
    } catch (e: any) {
      if (!controller.signal.aborted) setError(e.message)
    } finally {
      if (!controller.signal.aborted) setTesting(false)
    }
  }

  async function save() {
    reset()
    setSaving(true)
    try {
      const created = await api.monitors.create(input)
      onChanged?.(created.monitor.id)
      if (created.pushToken) setToken(created.pushToken)
      else onClose()
    } catch (e: any) {
      setError(e.message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Drawer open title={token ? t('Push 接入凭据') : t('新建观测项')} onClose={() => { if (!saving) onClose() }}
      footer={<>
        <span className="grow" />
        <Button variant="ghost" onClick={onClose} disabled={saving}>{t('关闭')}</Button>
        {!token && <Button variant="primary" onClick={save} disabled={saving || !input.name}>
          {saving ? <Spinner /> : <Plus size={14} />}{t('创建观测项')}
        </Button>}
      </>}>
      {token ? <PushCredentials token={token} /> : <fieldset className="monitor-create" disabled={saving}>
        <div className="seg-control" role="group" aria-label={t('观测类型')}>
          {(['http', 'port', 'push'] as const).map(key => (
            <button key={key} type="button" className={'seg-btn' + (type === key ? ' active' : '')}
              aria-pressed={type === key} onClick={() => { reset(); setType(key) }}>
              {key === 'http' ? 'HTTP' : key === 'port' ? t('端口') : 'Push'}
            </button>
          ))}
        </div>
        <div className="form-grid">
          <Field label={t('名称')}><input {...field('name')} maxLength={120} autoFocus /></Field>
          <Field label={t('分组')}><input {...field('group')} maxLength={120} placeholder={t('未分组')} /></Field>
          {type === 'http' && <Field label="URL" span><input {...field('url')} type="url" placeholder="https://example.com/health" /></Field>}
          {type === 'port' && <>
            <Field label={t('主机名或 IP')}><input {...field('hostname')} /></Field>
            <Field label={t('端口')}><input {...field('port')} type="number" min={1} max={65535} /></Field>
          </>}
          <Field label={type === 'push' ? t('预期上报周期（秒）') : t('检查频率（秒）')} hint={t('20–86400 秒')}>
            <input {...field('interval')} type="number" min={20} max={86400} />
          </Field>
          {type !== 'push' && <>
            <Field label={t('重试间隔（秒）')} hint={t('1–3600')}>
              <input {...field('retryInterval')} type="number" min={1} max={3600} />
            </Field>
            <Field label={t('出站模式')} span hint={t('代理使用设置页的配置。端口仅支持 SOCKS5 或 SOCKS5H。')}>
              <select {...field('outboundMode')}>
                <option value="follow">{t('跟随全局')}</option>
                <option value="direct">{t('钉：直连')}</option>
                <option value="proxy">{t('钉：代理')}</option>
              </select>
            </Field>
          </>}
        </div>
        {type === 'push' ? <WatchSettings watch={watch} change={v => { reset(); setWatch(v) }} interval={interval} /> :
          <div className="monitor-preview">
            <Button size="sm" onClick={preview} disabled={testing}>
              {testing ? <Spinner /> : <Activity size={14} />}{t('试测')}
            </Button>
            <span className="field-hint">{t('不写入历史')}</span>
            {result && <strong role="status" className={result.ok ? 'ok' : 'bad'}>{result.text}</strong>}
          </div>}
        {error && <div role="alert" className="alert">{error}</div>}
      </fieldset>}
    </Drawer>
  )
}
