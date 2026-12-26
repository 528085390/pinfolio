import dns from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import { Agent, buildConnector, fetch, type RequestInit, type Response } from 'undici'

// b1989f8 尚无探针统一出口。地址策略及直连接口来自 f59ae8f。
// 合入该版本后由 probe-target 和 outbound-dispatcher 提供同名函数，删除此文件。
// 公网单播。IPv6 限制在 2000::/3，排除转换、文档和协议保留段。
const excluded = new BlockList()
for (const cidr of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16',
  '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3',
  '2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20',
]) {
  const [ip, bits] = cidr.split('/')
  excluded.addSubnet(ip, Number(bits), isIP(ip) === 6 ? 'ipv6' : 'ipv4')
}
const localName = /(?:^|\.)(?:localhost|local|internal|localdomain|home\.arpa|lan)$/i
const platform = new Set(['169.254.169.254', '169.254.170.2', '100.100.100.200', '168.63.129.16', 'fd00:ec2::254'])

export class ProbeBlocked extends Error {
  constructor() { super('Outbound probe blocked by address policy (PINFOLIO_PROBE_ALLOWLIST)') }
}

// HTTP、端口及代理统一规范化，含缩写、八进制、十六进制和整数 IPv4。
function canonical(raw: string): string {
  const value = raw.trim()
  if (!value || /[\s/%\\?#@]/.test(value)) throw new ProbeBlocked()
  const literal = isIP(value) === 6 ? '[' + value + ']' : value
  if (literal.includes(':') && !/^\[[^\]]+\]$/.test(literal)) throw new ProbeBlocked()
  const host = URL.parse('http://' + literal)?.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (!host) throw new ProbeBlocked()
  return host
}

function exceptions(host: string) {
  const addresses = new Set<string>()
  for (const entry of (process.env.PINFOLIO_PROBE_ALLOWLIST ?? '').split(',')) {
    const [name, ip, extra] = entry.trim().toLowerCase().split('=')
    const literal = ip ?? name
    if (extra !== undefined || !isIP(literal) || literal.includes('%')) continue
    const address = canonical(literal)
    if ((ip === undefined ? address : name) === host) addresses.add(address)
  }
  return addresses
}

export async function resolveProbeHost(raw: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  const host = canonical(raw)
  const allowed = exceptions(host)
  const local = localName.test(host)
  if (local && !allowed.size) throw new ProbeBlocked()
  const addresses = isIP(host) ? [host] : await lookupAll(host, signal)
  // 显式名称绑定也约束公网应答，避免已授权服务漂移后收到凭据。
  for (const address of addresses) {
    if (platform.has(address) || address.startsWith('::ffff:')) throw new ProbeBlocked()
    const v6 = isIP(address) === 6
    if (allowed.size || local || (v6 && !/^[23][0-9a-f]{3}:/.test(address)) || excluded.check(address, v6 ? 'ipv6' : 'ipv4')) {
      if (!allowed.has(address)) throw new ProbeBlocked()
    }
  }
  return addresses[0]
}

// 系统 lookup 不能取消。超时后停止等待，迟到的结果没有任何拨号回调。
async function lookupAll(host: string, signal: AbortSignal) {
  let abort!: () => void
  const cancelled = new Promise<never>((_, reject) => { abort = () => reject(signal.reason) })
  signal.addEventListener('abort', abort, { once: true })
  try {
    const records = await Promise.race([dns.lookup(host, { all: true, order: 'ipv4first' }), cancelled])
    if (!records.length) throw new Error()
    return records.map(({ address }) => {
      if (!isIP(address) || address.includes('%')) throw new ProbeBlocked()
      return canonical(address)
    })
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof ProbeBlocked) throw error
    throw new Error('Probe DNS resolution failed')
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

export async function withProbeResponse<T>(
  raw: string, options: RequestInit & { signal: AbortSignal }, consume: (res: Response) => Promise<T>,
) {
  const url = URL.parse(raw)
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port === '0') {
    throw new ProbeBlocked()
  }
  const address = await resolveProbeHost(url.hostname, options.signal)
  const connect = buildConnector({ timeout: 15000 })
  const dispatcher = new Agent({
    connect(opts, cb) { return connect({ ...opts, hostname: address }, cb) },
  })
  try {
    const init: RequestInit & { dispatcher: Agent } = { ...options, redirect: 'manual', dispatcher }
    return await consume(await fetch(url, init))
  } finally {
    void dispatcher.destroy().catch(() => {})
  }
}
