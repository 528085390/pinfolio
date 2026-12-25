import { t } from '../../../i18n.js'
import { shortGroup, type ServiceRule } from '../../../metrics/services.js'

export type HostIdentity = { id: string; label?: string }

export function groupNameFor(host: HostIdentity): string {
  const label = String(host.label ?? '').trim()
  return label && label !== host.id ? label : host.id
}

export type SshSpec = { user: string; key: string; port?: number }
export type ProvisionInput = {
  hostId: string
  address: string
  groupName: string
  port?: number
  http?: { url: string; keyword?: string }
  services?: { unit: string; ssh: SshSpec }[]
}
export type PlannedMonitor = { name: string; payload: Record<string, unknown>; unit?: string }

const UNIT_RE = /^[A-Za-z0-9_.@:-]+$/

function monitorName(groupName: string, hostId: string, tail: string): string {
  const short = shortGroup(groupName) || hostId
  return short + ' / ' + tail
}

export function planMonitors(input: ProvisionInput): PlannedMonitor[] {
  const address = String(input.address ?? '').trim()
  const out: PlannedMonitor[] = []

  if (input.port !== undefined && input.port !== null) {
    const port = input.port
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(t('端口必须是 1–65535 的整数：{port}', { port: String(port) }))
    }
    if (!address) throw new Error(t('缺少主机地址，端口探测没法建'))
    const name = monitorName(input.groupName, input.hostId, '端口 ' + port + '（TCP）')
    out.push({ name, payload: { type: 'port', name, hostname: address, port } })
  }

  if (input.http) {
    const url = String(input.http.url ?? '').trim()
    if (!/^https?:\/\//i.test(url)) throw new Error(t('HTTP 站点地址要以 http:// 或 https:// 开头：{url}', { url }))
    const name = monitorName(input.groupName, input.hostId, 'HTTP 站点')
    const keyword = String(input.http.keyword ?? '').trim()
    const payload: Record<string, unknown> = { type: 'http', name, url, method: 'GET', maxredirects: 10 }
    if (keyword) payload.keyword = keyword
    out.push({ name, payload })
  }

  for (const svc of input.services || []) {
    const unit = String(svc.unit ?? '').trim()
    const ssh = svc.ssh
    if (!unit) throw new Error(t('systemd 服务缺单元名'))
    if (!UNIT_RE.test(unit)) throw new Error(t('单元名只能是字母、数字、点、下划线、@、冒号、短横线：{unit}', { unit }))
    if (!address) throw new Error(t('缺少主机地址，systemd 探测没法建'))
    if (!ssh || !String(ssh.user ?? '').trim()) throw new Error(t('systemd 探测需要 SSH 用户名'))
    if (!String(ssh.key ?? '').trim()) throw new Error(t('systemd 探测需要 SSH 私钥内容'))
    const name = monitorName(input.groupName, input.hostId, unit + ' 服务')
    out.push({
      name,
      unit,
      payload: {
        type: 'ssh', name, hostname: address, port: ssh.port || 22,
        ssh_username: String(ssh.user).trim(), ssh_auth_method: 'privateKey',
        ssh_private_key: String(ssh.key), ssh_command: 'systemctl is-active ' + unit,
      },
    })
  }

  return out
}

export function mergeServiceRules(existing: ServiceRule[], additions: ServiceRule[]): ServiceRule[] {
  const out = (existing || []).map((r) => ({ ...r }))
  for (const add of additions || []) {
    const i = out.findIndex((r) => r.host === add.host && r.unit === add.unit)
    if (i >= 0) out[i] = { ...add }
    else out.push({ ...add })
  }
  return out
}
