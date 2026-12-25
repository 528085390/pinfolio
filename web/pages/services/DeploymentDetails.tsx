import { useEffect, useRef, useState } from 'react'
import { t } from '../../lib/i18n'
import type { ServiceRow } from './model'

function CopyValue({ value, label }: { value: string; label: string }) {
  const [message, setMessage] = useState('')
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
      setMessage(t('已复制'))
      if (timerRef.current !== null) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        if (mountedRef.current && seq === seqRef.current) setMessage('')
      }, 2500)
    } catch {
      if (!mountedRef.current || seq !== seqRef.current) return
      setMessage(t('复制失败，请手动选择文本'))
    }
  }
  return (
    <div className="svc-copy">
      <code>{value}</code>
      <button type="button" className="btn btn-sm" onClick={copy}>{label}</button>
      <small role="status">{message}</small>
    </div>
  )
}

export function DeploymentDetails({ rows }: { rows: ServiceRow[] }) {
  const visible = rows.filter((r) => r.path.trim() || r.port?.trim())
  if (!visible.length) return null
  return (
    <details className="svc-details">
      <summary>{t('部署详情（{n}）', { n: visible.length })}</summary>
      {visible.map(({ server, srv, path, port }) => (
        <div key={server}>
          <strong>{srv.name}</strong>
          {path.trim() && <CopyValue key={'path:' + path} value={path} label={t('复制路径')} />}
          {port?.trim() && <CopyValue key={'port:' + port} value={port} label={t('复制端口')} />}
        </div>
      ))}
    </details>
  )
}
