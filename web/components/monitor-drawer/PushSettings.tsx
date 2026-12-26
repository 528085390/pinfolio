import { useState } from 'react'
import { Copy, KeyRound } from 'lucide-react'
import { api } from '../../lib/api'
import { API_BASE } from '../../lib/api/http'
import { copyText } from '../../lib/clipboard'
import { t } from '../../lib/i18n'
import { Button, Field } from '../ui'

export type WatchForm = { enabled: boolean; graceS: number }

export function WatchSettings({ watch, change, interval }: {
  watch: WatchForm
  change: (watch: WatchForm) => void
  interval: number
}) {
  return (
    <section className="push-settings">
      <label className="monitor-drawer-check">
        <input type="checkbox" name="watchEnabled" checked={watch.enabled}
          onChange={e => change({ ...watch, enabled: e.target.checked })} />
        {t('断报提醒')}
      </label>
      {watch.enabled && <>
        <Field label={t('宽限期（秒）')} hint={t('可设为 0–86400 秒')}>
          <input className="input" name="graceS" type="number" min={0} max={86400}
            value={Number.isNaN(watch.graceS) ? '' : watch.graceS}
            onChange={e => change({ ...watch, graceS: e.target.valueAsNumber })} />
        </Field>
        {Number.isInteger(watch.graceS) && watch.graceS >= 0 && <span className="field-hint">
          {t('从启用、恢复或上次实报起，超过 {interval} + {grace} = {total} 秒未上报即提醒。', {
            interval, grace: watch.graceS, total: interval + watch.graceS,
          })}
        </span>}
      </>}
    </section>
  )
}

// 凭据只保留在本次抽屉中，不进入列表、缓存或浏览器存储。
export function PushCredentials({ token }: { token: string }) {
  const [feedback, setFeedback] = useState('')
  const url = new URL(API_BASE + '/push/' + token, window.location.origin).href.replaceAll("'", '%27')
  const curl = "curl -fsS -X POST '" + url + "'"
  return (
    <section className="push-settings push-credentials">
      <strong>{t('仅此一次显示，关闭后无法再次查看')}</strong>
      {[[t('Push 地址'), url], ['curl', curl]].map(([label, value]) => (
        <div key={label}>
          <div className="push-copy">
            <span>{label}</span>
            <Button size="sm" onClick={async () => {
              setFeedback(await copyText(value) ? label + ' · ' + t('已复制') : t('复制失败，请手动复制'))
            }}><Copy size={13} />{t('复制')}</Button>
          </div>
          <code dir="ltr">{value}</code>
        </div>
      ))}
      <span role="status">{feedback}</span>
    </section>
  )
}

export function RotateToken({ id }: { id: number }) {
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function rotate() {
    if (!window.confirm(t('轮换后旧令牌立即失效，继续吗？'))) return
    setBusy(true)
    try {
      setToken((await api.monitors.rotate(id)).token)
    } catch {
      setError(t('轮换令牌失败，请重试'))
    } finally {
      setBusy(false)
    }
  }
  return token ? <PushCredentials token={token} /> : (
    <div className="push-copy">
      <Button size="sm" disabled={busy} onClick={rotate}><KeyRound size={14} />{t('轮换令牌')}</Button>
      {error && <span role="alert">{error}</span>}
    </div>
  )
}
