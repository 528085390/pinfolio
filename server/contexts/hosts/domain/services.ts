export type ServiceRule = { host: string; unit: string; match?: string; monitor?: number }
export type MonitorRef = { id: number; name: string; group: string }
export type UnitMonitor = { id: number; name: string }

export function shortGroup(name: string): string {
  const s = String(name || '')
  return s.replace(/\s*[（(][^）)]*[）)]\s*$/, '').trim() || s
}

export function shortName(name: string, group: string): string {
  const prefix = shortGroup(group) + ' / '
  return name.startsWith(prefix) ? name.slice(prefix.length) : name
}

function findMonitor(rule: ServiceRule, host: string, monitors: MonitorRef[]): MonitorRef | null {
  if (typeof rule.monitor === 'number' && Number.isFinite(rule.monitor)) {
    return monitors.find((m) => m && m.id === rule.monitor) || null
  }
  const match = String(rule.match || '').trim().toLowerCase()
  if (!match) return null
  return monitors.find((m) => m
    && shortGroup(m.group).toLowerCase() === host
    && shortName(m.name, m.group).toLowerCase().includes(match)) || null
}

export function resolveUnitMonitors(rules: ServiceRule[], hostId: string, monitors: MonitorRef[]): Record<string, UnitMonitor> {
  const out: Record<string, UnitMonitor> = {}
  if (!Array.isArray(rules)) return out
  const host = shortGroup(String(hostId || '')).toLowerCase()
  const list = Array.isArray(monitors) ? monitors : []
  for (const rule of rules) {
    if (!rule || typeof rule !== 'object') continue
    const unit = String(rule.unit || '').trim()
    const ruleHost = String(rule.host || '').trim().toLowerCase()
    if (!unit || !ruleHost || ruleHost !== host || out[unit]) continue
    const hit = findMonitor(rule, host, list)
    if (hit) out[unit] = { id: hit.id, name: hit.name }
  }
  return out
}

export function removeServiceRules(rules: ServiceRule[], host: string): ServiceRule[] {
  const want = String(host || '').trim().toLowerCase()
  if (!want) return rules
  return rules.filter((r) => String(r?.host || '').trim().toLowerCase() !== want)
}
