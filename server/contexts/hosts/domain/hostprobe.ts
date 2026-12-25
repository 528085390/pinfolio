export type HostProbeMonitorRow = {
  id: number
  name: string
  type: string
  group_name: string
  port: number | null
}

export type HostProbeBeatRow = {
  time: string
  status: number
  ping: number | null
  msg: string
}

export type ProbeBeat = { time: string; status: number; ping: number | null; msg: string }

export type HostProbe = {
  monitorId: number
  name: string
  type: string
  latencyMs: number | null
  lossPct: number | null
  beats: ProbeBeat[]
  at: string | null
}

export const PROBE_BEATS = 24

function weight(m: HostProbeMonitorRow): number {
  if (m.type === 'port') return m.port === 443 ? 0 : 1
  if (m.type === 'http') return 2
  return 9
}

export function pickProbeMonitor<T extends HostProbeMonitorRow>(rows: T[]): T | null {
  const usable = rows.filter((m) => m && (m.type === 'port' || m.type === 'http'))
  if (!usable.length) return null
  return usable.slice().sort((a, b) => weight(a) - weight(b) || a.id - b.id)[0]
}

export function matchGroupMonitors<T extends HostProbeMonitorRow>(rows: T[], hostId: string): T[] {
  const id = (hostId || '').trim().toLowerCase()
  if (!id) return []
  const hit = (s: string | null) => (s || '').trim().toLowerCase().startsWith(id)
  return rows.filter((m) => hit(m.group_name) || hit(m.name))
}

export function summarizeProbe(row: HostProbeMonitorRow, latestFirst: HostProbeBeatRow[], limit = PROBE_BEATS): HostProbe {
  const take = Math.max(0, Math.floor(limit))
  const beats = latestFirst
    .slice(0, take)
    .slice()
    .reverse()
    .map((b) => ({ time: String(b.time ?? ''), status: Number(b.status ?? 0), ping: typeof b.ping === 'number' ? b.ping : null, msg: String(b.msg ?? '') }))
  const up = beats.filter((b) => b.status === 1).length
  const down = beats.filter((b) => b.status === 0).length
  const decided = up + down
  const latency = [...beats].reverse().find((b) => b.ping !== null)?.ping ?? null
  return {
    monitorId: row.id,
    name: row.name,
    type: row.type,
    latencyMs: latency,
    lossPct: decided > 0 ? Math.round((down / decided) * 1000) / 10 : null,
    beats,
    at: beats.length ? beats[beats.length - 1].time || null : null,
  }
}
