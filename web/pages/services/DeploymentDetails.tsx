import { ImpactButton } from '../../components/ImpactDrawer'
import { useEffect, useRef, useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { cx } from '../../lib/cx'
import { t } from '../../lib/i18n'
import type { ServiceRow } from './model'

function CopyValue({ value, label }: { value: string; label: string }) {
  const [message, setMessage] = useState('')
  const [copied, setCopied] = useState(false)
  const [failed, setFailed] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)
  const seqRef = useRef(0)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (timerRef.current !== null) clearTimeout(timerRef.current)
    }
  }, [])
  async function copy() {
    const seq = ++seqRef.current
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    try {
      await navigator.clipboard.writeText(value)
      if (!mountedRef.current || seq !== seqRef.current) return
      setFailed(false)
      setCopied(true)
      setMessage(t('已复制'))
      if (timerRef.current !== null) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        if (mountedRef.current && seq === seqRef.current) {
          setMessage('')
          setCopied(false)
        }
      }, 2500)
    } catch {
      if (!mountedRef.current || seq !== seqRef.current) return
      setCopied(false)
      setFailed(true)
      setMessage(t('复制失败，请手动选择文本'))
    }
  }
  return (
    <div className="svc-copy">
      <code>{value}</code>
      <button type="button" className={cx('btn btn-sm svc-copy-btn', copied && 'is-ok')} onClick={copy}>
        {copied ? <Check size={11} /> : <Copy size={11} />}
        {label}
      </button>
      <small role="status" className={cx('svc-copy-status', copied && 'is-ok', failed && 'is-bad')}>{message}</small>
    </div>
  )
}

export function DeploymentDetails({ rows }: { rows: ServiceRow[] }) {
  const visible = rows.filter((r) => r.path.trim() || r.port?.trim())
  if (!visible.length) return null
  return (
    <details className="svc-details">
      <summary>{t('部署详情（{n}）', { n: visible.length })}</summary>
      <div className="svc-details-body">
        <ImpactButton kind="service" id={visible[0].service} />
        {visible.map(({ server, srv, path, port }) => (
          <div key={server} className="svc-details-row">
            <strong className="svc-details-srv">{srv.name}</strong>
            <ImpactButton kind="host" id={server} label={t('查看主机影响')} />
            {path.trim() && <CopyValue key={'path:' + path} value={path} label={t('复制路径')} />}
            {port?.trim() && <CopyValue key={'port:' + port} value={port} label={t('复制端口')} />}
          </div>
        ))}
      </div>
    </details>
  )
}
