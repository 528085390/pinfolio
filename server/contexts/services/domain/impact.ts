import { ident, referenceId, MAX_DEPLOYS, MAX_SERVERS, MAX_SERVICES, type ServicesLedger } from './model.js'

export type ImpactQuery = { kind: 'host' | 'service' | 'monitor' | 'asset'; id: string }
type Named = { id: number; name: string }
export function numericImpactId(id: string): number | undefined {
  return /^[1-9]\d*$/.test(id) ? referenceId(id) : undefined
}

export interface ImpactCache {
  hosts: { id: string; name: string; fresh: boolean; monitors?: number[] }[]
  monitors: (Named & { active: boolean; status?: number })[]
  assets: (Named & { hostId?: string; monitorIds?: number[] })[]
}
export interface ImpactReader {
  readCache(now: number): ImpactCache | Promise<ImpactCache>
}

type Issue = { code: string; location: string; ref?: string }
type Signal = 'unknown' | 'healthy' | 'down'

/** 直接检查原始行，保留被容错解析过滤的下标。不回传整行或文件路径。 */
function diagnose(raw: string, cache: ImpactCache, issues: Issue[]) {
  const root = JSON.parse(raw)
  const servers = new Set<string>()
  const services = new Set<string>()
  const keys = new Set<string>()
  const hosts = new Set(cache.hosts.map(h => h.id))
  const assets = new Set(cache.assets.map(a => a.id))
  const monitors = new Set(cache.monitors.map(m => m.id))
  const limits = { servers: MAX_SERVERS, services: MAX_SERVICES, deploys: MAX_DEPLOYS }
  for (const section of ['servers', 'services', 'deploys'] as const) {
    const rows = root[section]
    if (!Array.isArray(rows)) {
      issues.push({ code: 'invalid_section', location: section })
      continue
    }
    if (rows.length > limits[section]) issues.push({ code: 'limit_exceeded', location: section })
    rows.slice(0, limits[section]).forEach((row: any, index: number) => {
      const location = section + '[' + index + ']'
      function report(code: string, ref?: string) {
        issues.push({ code, location, ref })
      }
      if (!row || typeof row !== 'object' || Array.isArray(row)) return report('invalid_row')
      function check(value: unknown, known: Set<number>, code: string) {
        const n = referenceId(value)
        if (n !== undefined && !known.has(n)) report(code, String(n))
      }
      if (row.assetId != null) check(row.assetId, assets, 'unknown_asset')
      if (row.monitorId != null) check(row.monitorId, monitors, 'unknown_monitor')
      const ids = section === 'servers' ? row.monitors : row.monitor
      if (Array.isArray(ids)) ids.forEach(id => check(id, monitors, 'unknown_monitor'))
      else if (ids != null) report('invalid_monitors')
      if (section !== 'deploys') {
        const id = ident(row.id)
        if (!id || typeof row.name !== 'string' || !row.name.trim()) return report('missing_id_or_name')
        const seen = section === 'servers' ? servers : services
        if (seen.has(id)) report('duplicate_id', id)
        seen.add(id)
        if (section === 'servers' && !hosts.has(id)) report('unknown_host', id)
        return
      }
      const host = ident(row.server)
      const service = ident(row.service)
      if (!host || !service || typeof row.path !== 'string' || !row.path.trim()) report('missing_deploy_field')
      if (!servers.has(host)) report('unknown_server', host)
      if (!services.has(service)) report('unknown_service', service)
      const key = host + ':' + service
      if (keys.has(key)) report('duplicate_deployment', key)
      keys.add(key)
    })
  }
}

export function serviceImpact(query: ImpactQuery, ledger: ServicesLedger, cache: ImpactCache, now: number) {
  const warnings: string[] = []
  const unresolved: Issue[] = []
  if (ledger.status === 'ok') {
    diagnose(ledger.raw, cache, unresolved)
    if (unresolved.length) warnings.push('ledger_incomplete')
  } else warnings.push(ledger.status === 'missing' ? 'services_file_missing' : 'services_file_invalid')

  const hosts = new Map(cache.hosts.map(h => [h.id, h]))
  const monitors = new Map(cache.monitors.map(m => [m.id, m]))
  const data = ledger.status === 'ok' ? ledger.data : null
  const services = new Map(data?.services.map(s => [s.id, s]))
  const servers = new Map(data?.servers.map(s => [s.id, s]))
  const { kind, id } = query
  const numericId = numericImpactId(id)
  const entity = kind === 'service' ? services.get(id)
    : kind === 'host' ? hosts.get(id) ?? servers.get(id)
    : numericId === undefined ? undefined
    : kind === 'asset' ? cache.assets.find(a => a.id === numericId)
    : monitors.get(numericId)
  const target = entity ? { kind, id, name: entity.name } : null
  if (!target) warnings.push('target_not_found')

  const links = new Map<string, Set<number>>()
  const monitorLinks = new Map<number, Set<number>>()
  for (const asset of cache.assets) {
    for (const mid of asset.monitorIds ?? []) {
      if (!monitorLinks.has(mid)) monitorLinks.set(mid, new Set())
      monitorLinks.get(mid)!.add(asset.id)
    }
    for (const name of [asset.hostId, asset.name]) {
      if (!name) continue
      const key = name.trim().toLowerCase()
      if (!links.has(key)) links.set(key, new Set())
      links.get(key)!.add(asset.id)
    }
  }
  const seen = new Set<string>()
  const rows = (target ? data?.deploys ?? [] : []).flatMap(d => {
    const key = d.server + ':' + d.service
    if (seen.has(key)) return []
    seen.add(key)
    const server = servers.get(d.server)!
    const service = services.get(d.service)!
    const host = hosts.get(d.server)
    const monitorIds = [...new Set([...(d.monitor ?? []), d.monitorId].filter((n): n is number => !!n))]
    const related = [...monitorIds, server.monitorId, service.monitorId, ...server.monitors ?? [], ...host?.monitors ?? []]
    const assetIds = new Set(links.get(d.server.toLowerCase()))
    for (const n of [server.assetId, service.assetId, d.assetId]) if (n) assetIds.add(n)
    for (const mid of related) {
      if (mid) for (const aid of monitorLinks.get(mid) ?? []) assetIds.add(aid)
    }
    const beats = monitorIds.map(mid => monitors.get(mid))
    const status: Signal = !d.path || !host?.fresh || !beats.length ||
      beats.some(m => !m?.active || (m.status !== 0 && m.status !== 1))
      ? 'unknown' : beats.some(m => m?.status === 0) ? 'down' : 'healthy'
    const affected = kind === 'service' ? d.service === id : kind === 'host' ? d.server === id
      : numericId !== undefined && (kind === 'asset' ? assetIds.has(numericId) : related.includes(numericId))
    return [{ key, service: d.service, serviceName: service.name, server: d.server, hostName: host?.name || server.name,
      path: d.path, port: d.port, monitorIds: [...new Set(related.filter((n): n is number => !!n && monitors.has(n)))], assetIds: [...assetIds], status, affected }]
  })
  const affected = rows.filter(r => r.affected)
  const impacted = new Set(affected.map(r => r.service))
  const alternatives = rows.filter(r => impacted.has(r.service) && (!r.affected || kind === 'service') &&
    affected.some(a => a.service === r.service && a.server !== r.server))
    .map(({ service, server, hostName, status }) => ({ service, server, hostName, status, signalOnly: true as const }))
  const deployments = affected.map(({ affected: _, ...row }) => ({
    ...row,
    singleReplica: !rows.some(r => r.service === row.service && r.server !== row.server),
    noHealthyAlternative: !alternatives.some(a => a.service === row.service && a.server !== row.server && a.status === 'healthy'),
  }))
  const assetIds = new Set(deployments.flatMap(d => d.assetIds))
  return {
    asOf: new Date(now).toISOString(), query, target, deployments, alternatives,
    assets: cache.assets.filter(a => assetIds.has(a.id)).map(({ id, name }) => ({ id, name })), unresolved, warnings,
    summary: {
      affectedServices: impacted.size, affectedDeployments: deployments.length,
      singleReplicaCount: new Set(deployments.filter(d => d.noHealthyAlternative).map(d => d.service)).size,
      unknownStatusCount: deployments.filter(d => d.status === 'unknown').length, unresolvedCount: unresolved.length,
    },
  }
}
export type ImpactResult = ReturnType<typeof serviceImpact>
