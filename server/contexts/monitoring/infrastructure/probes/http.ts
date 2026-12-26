import { performance } from 'node:perf_hooks'
import { redactSecrets } from '../../../../secrets/crypto.js'
import { getHttpDispatcher } from '../outbound-dispatcher.js'
import type { MonitorRow, ResolvedOutbound, ProbeResult } from '../../domain/types.js'

export function isStatusAccepted(status: number, acceptedCodesStr?: string | null): boolean {
  if (!acceptedCodesStr || !acceptedCodesStr.trim()) {
    return status >= 200 && status <= 299
  }

  const trimmed = acceptedCodesStr.trim()
  let tokens: string[] = []

  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (Array.isArray(parsed)) {
        tokens = parsed.map(String)
      }
    } catch {
      tokens = [trimmed]
    }
  } else {
    tokens = trimmed.split(',').map((s) => s.trim()).filter(Boolean)
  }

  for (const token of tokens) {
    const range = token.split('-').map((s) => parseInt(s.trim(), 10))
    if (range.length === 1 && !isNaN(range[0])) {
      if (status === range[0]) return true
    } else if (range.length === 2 && !isNaN(range[0]) && !isNaN(range[1])) {
      if (status >= range[0] && status <= range[1]) return true
    }
  }

  return false
}

export async function probeHttp(
  monitor: MonitorRow,
  outbound: ResolvedOutbound,
  previewSignal?: AbortSignal,
): Promise<ProbeResult> {
  if (!monitor.url || !monitor.url.trim()) {
    return { status: 0, ping: null, msg: 'Missing URL' }
  }

  const timeoutMs = (monitor.timeout && monitor.timeout > 0 ? monitor.timeout : 10) * 1000
  const startTime = performance.now()

  let dispatcher: ReturnType<typeof getHttpDispatcher>
  try {
    const timeout = AbortSignal.timeout(Math.ceil(timeoutMs))
    const signal = previewSignal ? AbortSignal.any([previewSignal, timeout]) : timeout
    dispatcher = getHttpDispatcher(outbound, timeoutMs, previewSignal ? signal : undefined)
    const fetchOptions: RequestInit & { dispatcher?: typeof dispatcher } = { signal }
    // 试测只允许访问已校验的第一跳。常规任务继续使用 fetch 的默认重定向策略。
    if (previewSignal) fetchOptions.redirect = 'manual'
    if (dispatcher) fetchOptions.dispatcher = dispatcher

    const res = await fetch(monitor.url, fetchOptions)
    const ping = Math.round(performance.now() - startTime)

    if (previewSignal && res.status >= 300 && res.status < 400) {
      await res.body?.cancel()
      return { status: 0, ping, msg: String(res.status) }
    }
    const accepted = isStatusAccepted(res.status, monitor.accepted_statuscodes)
    if (!accepted) {
      await res.body?.cancel()
      const statusMsg = res.statusText ? `${res.status} - ${res.statusText}` : `${res.status}`
      return { status: 0, ping, msg: statusMsg }
    }

    if (monitor.keyword) {
      const text = await res.text()
      const found = text.includes(monitor.keyword)
      if (monitor.invert_keyword) {
        if (found) {
          return { status: 0, ping, msg: `Found keyword "${monitor.keyword}" (inverted)` }
        }
      } else {
        if (!found) {
          return { status: 0, ping, msg: `Keyword "${monitor.keyword}" not found` }
        }
      }
    } else {
      await res.body?.cancel()
    }

    const okMsg = res.statusText ? `${res.status} - ${res.statusText}` : `${res.status}`
    return { status: 1, ping, msg: okMsg }
  } catch (err: any) {
    return {
      status: 0,
      ping: null,
      msg: redactSecrets(err?.message || String(err)),
    }
  } finally {
    if (previewSignal && dispatcher) void dispatcher.destroy().catch(() => {})
  }
}
