import { isIP } from 'node:net'
import { t } from '../../../i18n.js'
import { ValidationError } from '../../../shared/domain/errors.js'
import { asStrictInt, buildMonitorPatch } from './patch.js'
import type { MonitorRow } from './types.js'

type Input = Record<string, unknown>

function invalid(): never {
  throw new ValidationError(t('请检查观测类型、名称、分组和周期设置'))
}

export function parseWatch(enabled: unknown, grace: unknown): number | null {
  if (typeof enabled !== 'boolean') invalid()
  const seconds = grace === undefined ? 60 : asStrictInt(grace)
  if (seconds === null || seconds < 0 || seconds > 86400) {
    throw new ValidationError(t('宽限期须为 0–86400 秒的整数'))
  }
  return enabled ? seconds : null
}

function label(raw: unknown, max: number): string {
  if (typeof raw !== 'string' || raw.length > max || /[\x00-\x1f\x7f]/.test(raw)) invalid()
  // 允许普通文字包含前缀，但不接受粘贴的完整生成令牌。
  if (/pb_push_[A-Za-z0-9_-]{32}/.test(raw)) invalid()
  return raw.trim()
}

function validHost(host: string) {
  if (isIP(host)) return true
  return host.length <= 253 && !/^[\d.]+$/.test(host) &&
    host.replace(/\.$/, '').split('.').every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part))
}

// 只映射允许的字段。代理只能从已配置的全局出口选取，不能随请求提交代理凭据。
export function parseStandalone(input: Input, preview = false) {
  const { type } = input
  if (type !== 'http' && type !== 'port' && (type !== 'push' || preview)) invalid()
  if ('proxy' in input || 'proxyUrl' in input || 'pushToken' in input) invalid()
  const name = label(input.name ?? '', 120)
  if (!name && !preview) invalid()
  const group = label(input.group ?? input.groupName ?? '', 120)
  const interval = input.interval === undefined ? 60 : asStrictInt(input.interval)
  if (!interval) invalid()
  const timeout = input.timeout === undefined ? Math.min(interval - 1, 20) : asStrictInt(input.timeout)
  const retries = input.maxretries === undefined ? 1 : asStrictInt(input.maxretries)
  if (timeout === null || retries === null) invalid()
  const built = buildMonitorPatch({
    interval, timeout, maxretries: retries, retryInterval: input.retryInterval,
    outboundMode: input.outboundMode === undefined ? 'follow' : input.outboundMode,
  }, {}, {})
  if ('error' in built) throw new ValidationError(built.error)
  const { outboundMode, retryInterval } = built.next
  if (type === 'push' && outboundMode !== 'follow') invalid()

  const row: MonitorRow = {
    id: 0, type, name, group_name: group, active: 1, interval, timeout,
    maxretries: retries, retry_interval: retryInterval ?? 5, outbound_mode: outboundMode === 'follow' ? null : outboundMode,
    url: null, hostname: null, port: null, keyword: null, invert_keyword: 0,
    accepted_statuscodes: '200-299', policy_json: null, push_token: null,
    ssh_username: null, ssh_password: null, ssh_private_key: null,
    ssh_passphrase: null, ssh_auth_method: null, ssh_command: null,
    description: label(input.description ?? '', 500), created_at: '', updated_at: '',
  }
  if (type === 'http') {
    const raw = label(input.url, 4096)
    const url = URL.parse(raw)
    let decoded: string
    try { decoded = decodeURIComponent(raw) } catch { invalid() }
    if (!url || !/^https?:\/\//i.test(raw) || !url.hostname || url.username || url.password ||
        url.port === '0' || /pb_push_/i.test(decoded) || /\/api\/push\//i.test(decodeURIComponent(url.pathname))) {
      throw new ValidationError(t('请输入不含登录凭据的 HTTP 或 HTTPS 地址'))
    }
    row.url = url.href
  } else if (type === 'port') {
    row.hostname = label(input.hostname ?? input.host, 253)
    row.port = asStrictInt(input.port)
    if (!validHost(row.hostname) || !row.port || row.port > 65535) {
      throw new ValidationError(t('请输入有效主机名或 IP 及 1–65535 的端口'))
    }
  }
  const graceS = type === 'push'
    ? parseWatch(input.watchEnabled === undefined ? true : input.watchEnabled, input.graceS) : null
  return { row, graceS }
}
