import { t } from '../../../i18n.js'
import { createHash } from 'node:crypto'
import type { OutboundConfig, ResolvedOutbound } from './types.js'

/** 只支持这四种（socks5h 默认：DNS 也交给代理解，避免本机解析泄漏） */
export type ProxyProtocol = 'socks5h' | 'socks5' | 'http' | 'https'

export const PROTOCOLS: readonly string[] = ['socks5h', 'socks5', 'http', 'https']

/** 读侧（GET）的代理形状：密码只回布尔 */
export type ProxyCfg = {
  protocol: ProxyProtocol
  host: string
  port: number
  username: string
  hasPassword: boolean
}

export type OutboundPayload = {
  mode: 'direct' | 'proxy'
  proxy: null | (Omit<ProxyCfg, 'hasPassword' | 'username'> & {
    username?: string | null
    password?: string | null
  })
}

export type OutboundValidation = { ok: true; value: OutboundPayload } | { ok: false; error: string }

/** 出站配置版本（不含凭据）：模式或代理变化换版本，凭据变化不换版本；非法 URL 只标 invalid */
export function outboundConfigVersion(outbound: Pick<ResolvedOutbound, 'mode' | 'proxy'>): string | null {
  let identity = outbound.mode
  if (outbound.mode === 'proxy' && outbound.proxy) {
    try {
      const u = new URL(outbound.proxy.trim())
      identity += '|' + u.protocol + '|' + u.host
    } catch {
      identity += '|invalid'
    }
  }
  return createHash('sha256').update(identity).digest('hex').slice(0, 12)
}

/** TCP / SSH 探针直连路径的纵深校验：只允许 socks5 / socks5h，返回规范化（trim 后）代理地址 */
export function assertSocksProxy(proxyUrl: string): string {
  const raw = String(proxyUrl ?? '').trim()
  if (!raw) {
    throw new Error(t('出站模式为「代理」但还没有配置代理服务器，已阻止直连（请检查 设置 → 出站模式）'))
  }
  let protocol: string
  try {
    protocol = new URL(raw).protocol.replace(':', '').toLowerCase()
  } catch {
    throw new Error(t('出站模式为「代理」但代理地址无效，已阻止直连（请检查 设置 → 出站模式）'))
  }
  if (protocol !== 'socks5' && protocol !== 'socks5h') {
    throw new Error(t('出站模式为「代理」但 {protocol} 不支持 TCP / SSH 探针（仅支持 socks5 / socks5h），已阻止直连', { protocol }))
  }
  return raw
}

/**
 * 执行探针前统一校验出口与协议矩阵。
 * 固定代理但缺配置、或协议不被该探针支持时，一律明确失败并**禁止发起默认直连请求**。
 */
export function validateOutboundForProbe(
  outbound: ResolvedOutbound,
  probeType: 'http' | 'port' | 'ssh',
): { ok: true; mode: 'direct' | 'proxy'; proxy: string | null; version: string | null }
  | { ok: false; mode: 'direct' | 'proxy'; version: string | null; error: string } {
  const version = outboundConfigVersion(outbound)
  if (outbound.mode === 'direct') {
    return { ok: true, mode: 'direct', proxy: null, version }
  }
  const raw = String(outbound.proxy ?? '').trim()
  if (!raw) {
    return {
      ok: false,
      mode: 'proxy',
      version,
      error: t('出站模式为「代理」但还没有配置代理服务器，已阻止直连（请检查 设置 → 出站模式）'),
    }
  }
  let protocol: string
  try {
    protocol = new URL(raw).protocol.replace(':', '').toLowerCase()
  } catch {
    return {
      ok: false,
      mode: 'proxy',
      version,
      error: t('出站模式为「代理」但代理地址无效，已阻止直连（请检查 设置 → 出站模式）'),
    }
  }
  if (!PROTOCOLS.includes(protocol)) {
    return {
      ok: false,
      mode: 'proxy',
      version,
      error: t('出站模式为「代理」但不支持协议 {protocol}（支持 socks5h / socks5 / http / https），已阻止直连', { protocol }),
    }
  }
  if (probeType !== 'http' && protocol !== 'socks5' && protocol !== 'socks5h') {
    return {
      ok: false,
      mode: 'proxy',
      version,
      error: t('出站模式为「代理」但 {protocol} 不支持 TCP / SSH 探针（仅支持 socks5 / socks5h），已阻止直连', { protocol }),
    }
  }
  return { ok: true, mode: 'proxy', proxy: raw, version }
}

/**
 * Resolve outbound routing (direct or proxy) based on monitor pin and global setting.
 */
export function resolveOutbound(
  monitorMode: string | null | undefined,
  global: OutboundConfig
): ResolvedOutbound {
  if (monitorMode === 'direct') {
    return {
      mode: 'direct',
      proxy: null,
      reason: 'pinned:direct',
    }
  }

  if (monitorMode === 'proxy') {
    return {
      mode: 'proxy',
      proxy: global.proxy,
      reason: 'pinned:proxy',
    }
  }

  return {
    mode: global.mode,
    proxy: global.mode === 'proxy' ? global.proxy : null,
    reason: 'follow:global',
  }
}

/* ---- 错误文案：逐字照抄 spec §3.3 的设置页提示 ---- */
const errMode = () => t('出站模式只能是 direct 或 proxy')
const errProtocol = () => t('不支持该代理协议（支持 socks5h / socks5 / http / https）')
const errHost = () => t('代理主机格式不对（只填主机或 IP，不要带 http:// 或端口）')
const errPort = () => t('代理端口必须是 1–65535 的整数')
const errInvalid = (field: string) => t('代理不可用：配置无效（{field}），请检查 设置 → 出站模式', { field })

const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null

export function validateOutboundBody(body: unknown): OutboundValidation {
  const b = asRecord(body)
  if (!b) return { ok: false, error: errMode() }

  if (b.mode === 'direct') return { ok: true, value: { mode: 'direct', proxy: null } }
  if (b.mode !== 'proxy') return { ok: false, error: errMode() }

  const raw = asRecord(b.proxy)
  if (!raw) return { ok: false, error: errInvalid(t('代理')) }

  const protocol = typeof raw.protocol === 'string' ? raw.protocol.trim().toLowerCase() : ''
  if (!PROTOCOLS.includes(protocol)) return { ok: false, error: errProtocol() }

  const host = typeof raw.host === 'string' ? raw.host.trim() : ''
  if (!host || /\s/.test(host) || host.includes('/') || host.includes(':') || SCHEME.test(host)) {
    return { ok: false, error: errHost() }
  }

  const port = raw.port
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, error: errPort() }
  }

  if (raw.username !== undefined && raw.username !== null && typeof raw.username !== 'string') {
    return { ok: false, error: errInvalid(t('账号')) }
  }

  if (raw.password !== undefined && raw.password !== null && typeof raw.password !== 'string') {
    return { ok: false, error: errInvalid(t('密码')) }
  }

  const proxy: Omit<ProxyCfg, 'hasPassword' | 'username'> & { username?: string; password?: string } = {
    protocol: protocol as ProxyProtocol,
    host,
    port,
  }
  if (typeof raw.username === 'string') {
    proxy.username = raw.username
  } else if (raw.username === null) {
    proxy.username = ''
  }
  if (typeof raw.password === 'string') {
    proxy.password = raw.password
  } else if (raw.password === null) {
    proxy.password = ''
  }
  return { ok: true, value: { mode: 'proxy', proxy } }
}

export function mergeProxySettings(current: any, incoming: any): any {
  const cur = asRecord(current) ?? {}
  const inc = asRecord(incoming) ?? {}
  const keep = (k: string) => inc[k] === undefined || inc[k] === null

  const protocol = keep('protocol') ? cur.protocol : inc.protocol
  const host = keep('host') ? cur.host || '' : inc.host
  const port = Number(keep('port') ? cur.port || 0 : inc.port)
  const username = keep('username') ? cur.username : inc.username

  return {
    protocol: protocol || 'socks5h',
    host,
    port,
    username: username === undefined || username === null ? '' : String(username),
    password:
      inc.password === undefined
        ? cur.password === undefined || cur.password === null
          ? ''
          : String(cur.password)
        : inc.password === null
          ? ''
          : String(inc.password),
  }
}

export function describe(p: ProxyCfg): string {
  const protocol = String(p?.protocol || '')
  const host = String(p?.host || '')
  const port = Number(p?.port || 0)
  return `${protocol} ${host}:${port}`
}
