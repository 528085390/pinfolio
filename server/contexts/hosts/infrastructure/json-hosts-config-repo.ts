import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadKey } from '../../../secrets/key.js'
import { readSecret } from '../../../secrets/crypto.js'
import { mergeMetricsFile, parseHosts, type HostMeta, type MetricsConfig } from '../domain/hostmeta.js'
import type { HostsConfigRepository } from '../domain/repositories.js'

const DEFAULT_HOSTS: HostMeta[] = []

export class JsonHostsConfigRepository implements HostsConfigRepository {
  private cached: MetricsConfig | null = null

  constructor(private readonly dataDir: string, private afterSave?: () => Promise<void>) {}

  private configFile(): string {
    return join(this.dataDir, 'metrics.json')
  }

  private readRaw(): any {
    try {
      return JSON.parse(readFileSync(this.configFile(), 'utf8'))
    } catch {
      return {}
    }
  }

  getConfig(): MetricsConfig {
    if (this.cached) return this.cached
    let base = process.env.PINBOARD_METRICS_BASE || ''
    let hosts = DEFAULT_HOSTS
    const j = this.readRaw()
    if (j && typeof j.base === 'string' && j.base.trim()) base = j.base.trim()
    try {
      base = base ? readSecret(base, loadKey(this.dataDir)) : ''
    } catch (e) {
      console.error('[metrics] 指标源地址解密失败（主密钥可能变了）:', String(e))
      base = ''
    }
    if (j && Array.isArray(j.hosts)) hosts = parseHosts(j.hosts)
    this.cached = { base: base ? base.replace(/\/+$/, '') + '/' : '', hosts }
    return this.cached
  }

  resetConfig(): void {
    this.cached = null
  }

  async saveHosts(hosts: HostMeta[]): Promise<HostMeta[]> {
    const file = this.configFile()
    const next = mergeMetricsFile(this.readRaw(), hosts)
    mkdirSync(this.dataDir, { recursive: true })
    const tmp = file + '.tmp'
    writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8')
    renameSync(tmp, file)
    this.resetConfig()
    await this.afterSave?.()
    return this.getConfig().hosts
  }
}
