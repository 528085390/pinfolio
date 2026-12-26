import { readFileSync } from 'node:fs'
import { t } from '../../../i18n.js'
import type { MonitorEnginePort, MonitorRepository } from '../../monitoring/domain/repositories.js'
import { groupNameFor, mergeServiceRules, planMonitors } from '../../monitoring/infrastructure/provision.js'
import type { HostMeta } from '../domain/hostmeta.js'
import type { HostProbeBeatRow, HostProbeMonitorRow } from '../domain/hostprobe.js'
import type { HostMonitorBridgePort, HostServiceRulesRepository, HostTemplates } from '../domain/repositories.js'

const KEY_MAX = 64 * 1024

export class HostMonitorBridgeAdapter implements HostMonitorBridgePort {
  constructor(
    private readonly monitorStore: MonitorRepository,
    private readonly getEngine: () => MonitorEnginePort | null,
    private readonly serviceRules: HostServiceRulesRepository,
    private readonly opts: { autoRollback?: boolean } = {},
  ) {}

  async getAllMonitors(): Promise<HostProbeMonitorRow[]> {
    return await this.monitorStore.getAllMonitors()
  }

  async getRecentHeartbeats(monitorId: number, limit: number): Promise<HostProbeBeatRow[]> {
    return await this.monitorStore.getRecentHeartbeats(monitorId, limit)
  }

  readTemplates(body: any): HostTemplates {
    const port = body?.port === undefined || body?.port === null || body?.port === ''
      ? undefined
      : Number(body.port)
    const http = body?.http && String(body.http.url ?? '').trim()
      ? { url: String(body.http.url).trim(), keyword: String(body.http.keyword ?? '').trim() }
      : undefined
    const services: HostTemplates['services'] = []
    for (const s of Array.isArray(body?.services) ? body.services : []) {
      const unit = String(s?.unit ?? '').trim()
      if (!unit) continue
      const user = String(s?.user ?? '').trim()
      const keyPath = String(s?.keyPath ?? '').trim()
      if (!user) throw new Error(t('systemd 探测要填 SSH 用户名（{unit}）', { unit }))
      if (!keyPath) throw new Error(t('systemd 探测要填 SSH 私钥路径（{unit}）', { unit }))
      let key: string
      try {
        key = readFileSync(keyPath, 'utf8')
      } catch {
        throw new Error(t('读不到私钥：{path}', { path: keyPath }))
      }
      if (key.length > KEY_MAX) throw new Error(t('私钥文件太大（超过 64 KB）：{path}', { path: keyPath }))
      if (!/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(key)) {
        throw new Error(t('这个文件不是 OpenSSH / PEM 私钥：{path}', { path: keyPath }))
      }
      services.push({ unit, ssh: { user, key } })
    }
    return { port, http, services }
  }

  async provisionMonitors(
    host: HostMeta,
    address: string,
    templates: HostTemplates,
  ): Promise<{ ok: true; groupName: string; monitors: { id: number; name: string; unit?: string }[] } | { ok: false; error: string }> {
    try {
      const groupName = groupNameFor(host)
      const planned = planMonitors({
        hostId: host.id,
        address,
        groupName,
        port: templates.port,
        http: templates.http,
        services: templates.services,
      })
      const created: { id: number; name: string; unit?: string }[] = []
      try {
        for (const p of planned) {
          const id = await this.monitorStore.insertMonitor({
            ...p.payload,
            group_name: groupName,
          })
          created.push({ id, name: p.name, unit: p.unit })
        }
      } catch (e) {
        if (!this.opts.autoRollback) {
          for (const m of created) {
            try {
              await this.monitorStore.deleteMonitor(m.id)
            } catch {
              // 忽略补偿删除错误，避免覆盖原始异常
            }
          }
        }
        throw e
      }
      const additions = created
        .filter((m) => m.unit)
        .map((m) => ({ host: host.id, unit: m.unit as string, monitor: m.id }))
      if (additions.length) await this.serviceRules.save(mergeServiceRules(await this.serviceRules.load(), additions))
      return { ok: true, groupName, monitors: created }
    } catch (e: any) {
      return { ok: false, error: String(e?.message || e) }
    }
  }

  async deleteMonitor(id: number): Promise<void> {
    await this.monitorStore.deleteMonitor(id)
  }

  async refreshSchedule(): Promise<void> {
    await this.getEngine()?.refreshSchedule()
  }
}
