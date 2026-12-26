import type { MonitorProbePort } from '../../domain/repositories.js'
import type { MonitorRow, ProbeResult, ResolvedOutbound } from '../../domain/types.js'
import { probeHttp } from './http.js'
import { probePort } from './port.js'
import { probeSsh } from './ssh.js'

export class DefaultMonitorProbeAdapter implements MonitorProbePort {
  async probe(monitor: MonitorRow, outbound: ResolvedOutbound, previewSignal?: AbortSignal): Promise<ProbeResult> {
    if (monitor.type === 'http') return probeHttp(monitor, outbound, previewSignal)
    if (monitor.type === 'port') return probePort(monitor, outbound, previewSignal)
    if (monitor.type === 'ssh') return probeSsh(monitor, outbound)
    if (monitor.type === 'push') {
      return {
        status: 0,
        ping: null,
        msg: 'Push monitors cannot be probed actively',
      }
    }
    return {
      status: 0,
      ping: null,
      msg: `Unknown monitor type: ${(monitor as any).type}`,
    }
  }
}
