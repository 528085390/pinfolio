import { performance } from 'node:perf_hooks'
import { probeFailure } from '../probe-target.js'
import { withProbeResponse } from '../outbound-dispatcher.js'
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

  try {
    const timeout = AbortSignal.timeout(Math.ceil(timeoutMs))
    const signal = previewSignal ? AbortSignal.any([previewSignal, timeout]) : timeout
    return await withProbeResponse(monitor.url, { signal }, async res => {
      const ping = Math.round(performance.now() - startTime)
      const status = String(res.status)
      if ((res.status >= 300 && res.status < 400) || !isStatusAccepted(res.status, monitor.accepted_statuscodes)) {
        await res.body?.cancel()
        return { status: 0, ping, msg: status }
      }
      if (monitor.keyword) {
        const found = (await res.text()).includes(monitor.keyword)
        if (monitor.invert_keyword ? found : !found) {
          return { status: 0, ping, msg: found ? 'Found inverted keyword' : 'Keyword not found' }
        }
      } else {
        await res.body?.cancel()
      }
      return { status: 1, ping, msg: status }
    }, outbound)
  } catch (error) {
    return probeFailure(error, outbound)
  }
}
