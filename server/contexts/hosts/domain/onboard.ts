import { t } from '../../../i18n.js'

const UNIT_RE = /^[A-Za-z0-9@:._-]+$/
const MAX_UNITS = 16
const MAX_DISKS = 8
export const INSTALL_PATH = '/tmp/node-metrics-install.sh'
export const INSTALL_URL = process.env.METRICS_INSTALL_URL || ''

export function buildIngestUrl(base: string): string {
  const trimmed = String(base ?? '').trim()
  if (!trimmed) throw new Error(t('metrics base 为空，无法生成上报地址'))
  if (trimmed.startsWith('ssh:')) return 'file://' + trimmed.slice(4).replace(/\/+$/, '')
  const marker = '/metrics/'
  const cut = trimmed.indexOf(marker)
  if (cut < 0) throw new Error(t('metrics base 里没有 /metrics/ 段，无法生成上报地址'))
  const token = trimmed.slice(cut + marker.length).replace(/\/+$/, '')
  if (!token) throw new Error(t('metrics base 里没有 token，无法生成上报地址'))
  return trimmed.slice(0, cut) + '/metrics-ingest/' + token
}

export function parseUnits(text?: string | null): string[] {
  const out: string[] = []
  for (const raw of String(text ?? '').split(/[\s,]+/)) {
    const unit = raw.trim()
    if (!unit) continue
    if (!UNIT_RE.test(unit)) throw new Error(t('单元名只能用字母、数字、@ : . _ -：{unit}', { unit }))
    if (!out.includes(unit)) out.push(unit)
  }
  if (out.length > MAX_UNITS) throw new Error(t('服务清单最多 {n} 个', { n: MAX_UNITS }))
  return out
}

export function parseDisks(text?: string | null): string[] {
  const out: string[] = []
  for (const raw of String(text ?? '').split(/[\s,]+/)) {
    const p = raw.trim()
    if (!p) continue
    if (!p.startsWith('/') || /\s/.test(p)) throw new Error(t('磁盘路径要以 / 开头，且不能含空格：{p}', { p }))
    if (!out.includes(p)) out.push(p)
  }
  if (out.length > MAX_DISKS) throw new Error(t('磁盘路径最多 {n} 个', { n: MAX_DISKS }))
  return out.length ? out : ['/']
}

export function shq(value: string): string {
  return "'" + String(value).replace(/'/g, "'\\''") + "'"
}

export type InstallCommandInput = {
  installUrl: string
  ingestUrl: string
  hostId: string
  units: string[]
  disks: string[]
}

export function buildInstallCommand(input: InstallCommandInput): string {
  const units = (input.units || []).join(' ')
  const disks = (input.disks && input.disks.length ? input.disks : ['/']).join(' ')
  const args = [input.ingestUrl, input.hostId, units, disks].map((v) => shq(String(v ?? '')))
  return 'curl -fsSL ' + shq(input.installUrl || INSTALL_URL) + ' -o ' + INSTALL_PATH
    + ' && sudo bash ' + INSTALL_PATH + ' ' + args.join(' ')
}

export function confPath(): string {
  return '/etc/node-metrics.conf'
}
