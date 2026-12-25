import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { HostServiceRulesRepository } from '../domain/repositories.js'
import type { ServiceRule } from '../domain/services.js'

const SERVICES_FILE = process.env.HOST_SERVICES || join(process.cwd(), 'host-services.json')

export function saveServiceRules(rules: ServiceRule[], file: string = SERVICES_FILE): ServiceRule[] {
  const tmp = file + '.tmp'
  writeFileSync(tmp, JSON.stringify(rules, null, 2) + '\n', 'utf8')
  renameSync(tmp, file)
  return rules
}

export function loadServiceRules(file: string = SERVICES_FILE): ServiceRule[] {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (!Array.isArray(parsed)) return []
    const out: ServiceRule[] = []
    for (const r of parsed) {
      if (!r || typeof r !== 'object') continue
      const host = String(r.host || '').trim()
      const unit = String(r.unit || '').trim()
      if (!host || !unit) continue
      const rule: ServiceRule = { host, unit }
      const match = String(r.match || '').trim()
      if (match) rule.match = match
      const monitor = Number(r.monitor)
      if (Number.isFinite(monitor) && monitor > 0) rule.monitor = Math.floor(monitor)
      if (!rule.match && !rule.monitor) continue
      out.push(rule)
    }
    return out
  } catch {
    return []
  }
}

export class JsonServiceRulesRepository implements HostServiceRulesRepository {
  constructor(private readonly file: string = SERVICES_FILE) {}

  load(): ServiceRule[] {
    return loadServiceRules(this.file)
  }

  save(rules: ServiceRule[]): ServiceRule[] {
    return saveServiceRules(rules, this.file)
  }
}
