import { t } from '../../../i18n.js'
import { addHost, patchHost, removeHost, visibleFailures } from '../domain/hostmeta.js'
import {
  PROBE_BEATS,
  matchGroupMonitors,
  pickProbeMonitor,
  summarizeProbe,
  type HostProbe,
  type HostProbeMonitorRow,
} from '../domain/hostprobe.js'
import { INSTALL_URL, buildIngestUrl, buildInstallCommand } from '../domain/onboard.js'
import type {
  HostMetricsCollectorPort,
  HostMonitorBridgePort,
  HostSamplesRepository,
  HostServiceRulesRepository,
  HostTemplates,
  HostsConfigRepository,
} from '../domain/repositories.js'
import { removeServiceRules, resolveUnitMonitors, type MonitorRef } from '../domain/services.js'

export const STALE_SEC = 180
const SERIES_SEC = 86400

export interface HostsUseCasesDeps {
  config: HostsConfigRepository
  samples: HostSamplesRepository
  serviceRules: HostServiceRulesRepository
  collector: HostMetricsCollectorPort
  monitors: HostMonitorBridgePort
}

export class HostsUseCases {
  constructor(private readonly deps: HostsUseCasesDeps) {}

  private async monitorRefs(): Promise<MonitorRef[]> {
    try {
      return (await this.deps.monitors.getAllMonitors()).map((m) => ({ id: m.id, name: m.name, group: m.group_name }))
    } catch {
      return []
    }
  }

  private async monitorRowsById(): Promise<Map<number, HostProbeMonitorRow>> {
    const map = new Map<number, HostProbeMonitorRow>()
    try {
      for (const m of await this.deps.monitors.getAllMonitors()) map.set(m.id, m)
    } catch {
      // ignore
    }
    return map
  }

  private async probeFor(
    ids: number[],
    byId: Map<number, HostProbeMonitorRow>,
    hostId: string,
  ): Promise<HostProbe | null> {
    const rows = ids.map((id) => byId.get(id)).filter((m): m is HostProbeMonitorRow => Boolean(m))
    const pick = pickProbeMonitor(rows) ?? pickProbeMonitor(matchGroupMonitors([...byId.values()], hostId))
    if (!pick) return null
    try {
      return summarizeProbe(pick, await this.deps.monitors.getRecentHeartbeats(pick.id, PROBE_BEATS))
    } catch {
      return null
    }
  }

  async buildPayload() {
    const cfg = await this.deps.config.getConfig()
    const rules = await this.deps.serviceRules.load()
    const refs = await this.monitorRefs()
    const byId = await this.monitorRowsById()
    const latest = await this.deps.samples.latestSamples()
    const now = Math.floor(Date.now() / 1000)
    const hosts = await Promise.all(
      cfg.hosts.map(async (h) => {
        const paused = h.paused === true
        const unitMonitors = rules.length ? resolveUnitMonitors(rules, h.id, refs) : {}
        const probeIds = [...new Set([...(h.monitors ?? []), ...Object.values(unitMonitors).map((m) => m.id)])]
        const probe = await this.probeFor(probeIds, byId, h.id)
        const row = latest.get(h.id)
        if (!row) {
          return {
            id: h.id, label: h.label, note: h.note, expires: h.expires, address: h.address, paused, unitMonitors, probe,
            online: false, staleSec: null, series: [] as [number, number, number][],
          }
        }
        const staleSec = Math.max(0, now - row.ts)
        return {
          ...row.data,
          id: h.id,
          label: h.label,
          note: h.note,
          expires: h.expires,
          address: h.address,
          paused,
          online: !paused && staleSec <= STALE_SEC,
          staleSec,
          series: await this.deps.samples.seriesSince(h.id, now - SERIES_SEC),
          unitMonitors,
          probe,
        }
      }),
    )
    const p = this.deps.collector.lastPoll()
    return {
      hosts,
      updatedAt: new Date().toISOString(),
      polledAt: p.at ? new Date(p.at).toISOString() : null,
      pollOk: p.ok,
      pollFailed: visibleFailures(p.failed, cfg.hosts).filter((f) => latest.has(f.id)),
      samples: await this.deps.samples.sampleCount(),
    }
  }

  async listHosts() {
    const cfg = await this.deps.config.getConfig()
    if (!cfg.base) {
      return { ok: false as const, status: 500 as const, error: t('还没配指标源：在 data/metrics.json 里写 base 和 hosts'), hosts: [] }
    }
    if ((await this.deps.samples.sampleCount()) === 0) await this.deps.collector.pollAll(true).catch(() => {})
    else void this.deps.collector.pollAll().catch(() => {})
    return { ok: true as const, data: await this.buildPayload() }
  }

  async refreshHosts() {
    await this.deps.collector.pollAll(true, true)
    return this.buildPayload()
  }

  async createHost(body: any) {
    let templates: HostTemplates
    try {
      templates = this.deps.monitors.readTemplates(body)
    } catch (e: any) {
      return { ok: false as const, status: 400 as const, error: String(e?.message || e) }
    }
    const address = String(body?.address ?? '').trim()
    const wantsMonitors = templates.port !== undefined || Boolean(templates.http) || templates.services.length > 0
    if (wantsMonitors && !address) {
      return { ok: false as const, status: 400 as const, error: t('勾了观测项就要填主机地址（IP 或域名）') }
    }

    const r = addHost((await this.deps.config.getConfig()).hosts, { ...body, address })
    if (!r.ok) {
      return { ok: false as const, status: (r.error.startsWith(t('已经有这台主机：')) ? 409 : 400) as 400 | 409, error: r.error }
    }
    const host = r.hosts.find((h) => h.id === String(body?.id ?? '').trim()) || r.hosts[r.hosts.length - 1]

    let provision: Record<string, unknown> | null = null
    if (wantsMonitors && this.deps.config.saveHostWithMonitors) {
      // PG 单事务原子路径：写主机配置 + 建关联探针 + 回填 host.monitors 同事务提交，失败全回滚
      let provResult: Record<string, unknown> | null = null
      try {
        await this.deps.config.saveHostWithMonitors(host, async (targetHost) => {
          const p = await this.deps.monitors.provisionMonitors(targetHost, targetHost.address || address, templates)
          if (!p.ok) {
            throw new Error(p.error)
          }
          provResult = p
          return p.monitors.map((m) => m.id)
        })
        await this.deps.monitors.refreshSchedule()
        provision = provResult
      } catch (e: any) {
        return { ok: false as const, status: 500 as const, error: String(e?.message || e) }
      }
    } else {
      await this.deps.config.saveHosts(r.hosts)
      if (wantsMonitors) {
        const p = await this.deps.monitors.provisionMonitors(host, host.address || address, templates)
        if (p.ok) {
          const tagged = patchHost((await this.deps.config.getConfig()).hosts, host.id, { monitors: p.monitors.map((m) => m.id) })
          if (tagged.ok) await this.deps.config.saveHosts(tagged.hosts)
          await this.deps.monitors.refreshSchedule()
        }
        provision = p
      }
    }

    await this.deps.collector.pollAll(true).catch(() => {})
    return { ok: true as const, data: { ...(await this.buildPayload()), provision } }
  }

  async getOnboardInfo(idRaw: string, requestOrigin: string) {
    const cfg = await this.deps.config.getConfig()
    const want = idRaw.trim().toLowerCase()
    const host = cfg.hosts.find((h) => h.id.toLowerCase() === want)
    if (!host) return { ok: false as const, status: 404 as const, error: t('没有这台主机：') + idRaw }
    let ingestUrl: string
    try {
      ingestUrl = buildIngestUrl(cfg.base)
    } catch (e: any) {
      return { ok: false as const, status: 500 as const, error: String(e?.message || e) }
    }
    const units = host.units ?? []
    const disks = host.disks && host.disks.length ? host.disks : ['/']
    const origin = process.env.PUBLIC_URL || requestOrigin
    const installUrl = INSTALL_URL || origin + '/nm/node-metrics-install.sh'
    const command = buildInstallCommand({ installUrl, ingestUrl, hostId: host.id, units, disks })
    const latest = (await this.deps.samples.latestSamples()).get(host.id)
    const now = Math.floor(Date.now() / 1000)
    return {
      ok: true as const,
      data: {
        hostId: host.id,
        label: host.label,
        address: host.address ?? null,
        units,
        disks,
        installUrl,
        ingestUrl,
        command,
        ready: Boolean(latest),
        firstSampleAt: latest ? new Date(latest.ts * 1000).toISOString() : null,
        staleSec: latest ? Math.max(0, now - latest.ts) : null,
      },
    }
  }

  async patchHost(id: string, body: any) {
    const r = patchHost((await this.deps.config.getConfig()).hosts, id, body)
    if (!r.ok) {
      return { ok: false as const, status: (r.error.startsWith(t('没有这台主机：')) ? 404 : 400) as 400 | 404, error: r.error }
    }
    await this.deps.config.saveHosts(r.hosts)
    if (body?.paused === false) await this.deps.collector.pollAll(true).catch(() => {})
    return { ok: true as const, data: await this.buildPayload() }
  }

  async deleteHost(id: string, confirmRaw: string, purge: boolean) {
    const confirm = confirmRaw.trim()
    if (!confirm || confirm.toLowerCase() !== id.trim().toLowerCase()) {
      return { ok: false as const, status: 400 as const, error: t('要手输主机 id（{id}）确认删除', { id }) }
    }
    const cfg = await this.deps.config.getConfig()
    const target = cfg.hosts.find((h) => h.id.toLowerCase() === id.trim().toLowerCase())
    const r = removeHost(cfg.hosts, id)
    if (!r.ok) return { ok: false as const, status: 404 as const, error: r.error }
    await this.deps.config.saveHosts(r.hosts)
    const purged = purge && target ? await this.deps.samples.deleteSamples(target.id) : 0
    let monitorsDeleted = 0
    const monitorsFailed: number[] = []
    if (purge && target) {
      for (const mid of target.monitors ?? []) {
        try {
          await this.deps.monitors.deleteMonitor(mid)
          monitorsDeleted++
        } catch {
          monitorsFailed.push(mid)
        }
      }
      const rules = await this.deps.serviceRules.load()
      const kept = removeServiceRules(rules, target.id)
      if (kept.length !== rules.length) await this.deps.serviceRules.save(kept)
      await this.deps.monitors.refreshSchedule()
    }
    return { ok: true as const, data: { ...(await this.buildPayload()), purged, monitorsDeleted, monitorsFailed } }
  }
}
