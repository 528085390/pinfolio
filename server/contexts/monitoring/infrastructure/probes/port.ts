import { t } from '../../../../i18n.js'
import { once } from 'node:events'
import { ProbeBlocked, probeFailure, resolveProbeHost } from '../probe-target.js'
import net from 'node:net'
import { performance } from 'node:perf_hooks'
import { assertSocksProxy } from '../../domain/outbound.js'
import { createSocksSocket } from '../outbound-dispatcher.js'
import type { MonitorRow, ResolvedOutbound, ProbeResult } from '../../domain/types.js'

export async function probePort(
  monitor: MonitorRow,
  outbound: ResolvedOutbound,
  previewSignal?: AbortSignal,
): Promise<ProbeResult> {
  if (!monitor.hostname || !monitor.hostname.trim() || !monitor.port) {
    return { status: 0, ping: null, msg: 'Missing hostname or port' }
  }

  const timeoutMs = (monitor.timeout && monitor.timeout > 0 ? monitor.timeout : 10) * 1000
  const startTime = performance.now()

  const timeout = AbortSignal.timeout(Math.ceil(timeoutMs))
  const signal = previewSignal ? AbortSignal.any([previewSignal, timeout]) : timeout
  let socket: net.Socket | undefined
  try {
    if (outbound.mode === 'proxy') {
      const proxy = assertSocksProxy(outbound.proxy ?? '')
      socket = await createSocksSocket(proxy, monitor.hostname, monitor.port, timeoutMs, signal)
    } else {
      const host = await resolveProbeHost(monitor.hostname, signal)
      socket = net.createConnection({ host, port: monitor.port, signal })
      await once(socket, 'connect')
    }
    const ping = Math.round(performance.now() - startTime)
    return { status: 1, ping, msg: outbound.mode === 'proxy' ? t('[经代理] 连接成功') : t('连接成功') }
  } catch (error) {
    if (error instanceof ProbeBlocked) return probeFailure(error, outbound)
    return probeFailure(signal.aborted ? new Error('Connection timed out or aborted') : error, outbound)
  } finally {
    socket?.destroy()
  }
}
