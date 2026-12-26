import { t } from '../../../i18n.js'
import { once } from 'node:events'
import net from 'node:net'
import { SocksClient } from 'socks'
import { Agent, buildConnector, Client, fetch, type RequestInit, type Response } from 'undici'
import { assertSocksProxy, validateOutboundForProbe } from '../domain/outbound.js'
import type { ResolvedOutbound } from '../domain/types.js'
import { ProbeBlocked, resolveProbeHost } from './probe-target.js'

type Endpoint = { address: string; port: number }

async function socksTunnel(url: URL, proxy: Endpoint, target: Endpoint, timeout: number, signal: AbortSignal) {
  signal.throwIfAborted()
  const transport = net.createConnection({ host: proxy.address, port: proxy.port, signal })
  try {
    await once(transport, 'connect')
    signal.throwIfAborted()
    const { socket } = await SocksClient.createConnection({
      existing_socket: transport,
      proxy: {
        host: proxy.address, port: proxy.port, type: 5,
        userId: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
      },
      // socks5h 也只发已核验的 IP，不能让代理再次解析。
      destination: { host: target.address, port: target.port },
      command: 'connect', timeout,
    })
    return socket
  } catch (error) {
    transport.destroy()
    signal.throwIfAborted()
    if (error instanceof Error && /timed?\s*out/i.test(error.message)) {
      throw new Error(t('SOCKS 代理连接超时（{timeoutMs}ms）', { timeoutMs: timeout }))
    }
    throw new Error(t('SOCKS 代理连接失败'))
  }
}

export async function createSocksSocket(
  proxyUrl: string, targetHost: string, targetPort: number, timeoutMs = 10000,
  signal = AbortSignal.timeout(Math.ceil(timeoutMs)),
): Promise<net.Socket> {
  const url = new URL(assertSocksProxy(proxyUrl))
  if (!Number(url.port)) throw new Error(t('代理端口必须是 1–65535 的整数'))
  const address = await resolveProbeHost(targetHost, signal)
  const proxy = { address: await resolveProbeHost(url.hostname, signal), port: Number(url.port) }
  return socksTunnel(url, proxy, { address, port: targetPort }, timeoutMs, signal)
}

// CONNECT 的请求目标和 Host 均用 IP，隧道内的 Host、TLS SNI 和证书校验仍用原域名。
async function httpTunnel(url: URL, proxy: Endpoint, target: Endpoint, signal: AbortSignal) {
  const connect = buildConnector({ allowH2: false })
  const client = new Client(url.origin, {
    connect: (opts, cb) => connect({ ...opts, hostname: proxy.address }, cb),
  })
  try {
    const host = net.isIPv6(target.address) ? '[' + target.address + ']' : target.address
    const path = host + ':' + target.port
    const headers: Record<string, string> = { host: path }
    if (url.username || url.password) {
      const auth = decodeURIComponent(url.username) + ':' + decodeURIComponent(url.password)
      headers['proxy-authorization'] = 'Basic ' + Buffer.from(auth).toString('base64')
    }
    const { socket, statusCode } = await client.connect({ path, headers, signal })
    if (statusCode !== 200 || signal.aborted) {
      socket.destroy()
      throw new Error(t('HTTP 代理 CONNECT 失败'))
    }
    return socket as net.Socket
  } finally {
    void client.destroy().catch(() => {})
  }
}

export async function getHttpDispatcher(
  outbound: ResolvedOutbound, url: URL, signal: AbortSignal, timeoutMs = 15000,
) {
  const check = validateOutboundForProbe(outbound, 'http')
  if (!check.ok) throw new Error(check.error)
  const target = {
    address: await resolveProbeHost(url.hostname, signal),
    port: Number(url.port) || (url.protocol === 'https:' ? 443 : 80),
  }
  const connect = buildConnector({ timeout: timeoutMs })
  let tunnel: (() => Promise<net.Socket>) | undefined
  if (check.proxy) {
    const proxyUrl = new URL(check.proxy)
    const socks = proxyUrl.protocol.startsWith('socks')
    const port = Number(proxyUrl.port || (socks ? 0 : proxyUrl.protocol === 'https:' ? 443 : 80))
    if (!port) throw new Error(t('代理端口必须是 1–65535 的整数'))
    const proxy = { address: await resolveProbeHost(proxyUrl.hostname, signal), port }
    tunnel = socks
      ? () => socksTunnel(proxyUrl, proxy, target, timeoutMs, signal)
      : () => httpTunnel(proxyUrl, proxy, target, signal)
  }
  return new Agent({
    connect(opts, cb) {
      const pinned = { ...opts, hostname: target.address }
      if (!tunnel) return connect(pinned, cb)
      tunnel().then(socket => {
        if (opts.protocol === 'https:') connect({ ...pinned, httpSocket: socket }, cb)
        else cb(null, socket)
      }).catch(error => cb(error, null))
    },
  })
}

// 每次探测独立解析并固定连接地址，响应消费完毕即销毁连接池。
export async function withProbeResponse<T>(
  raw: string, options: RequestInit & { signal: AbortSignal }, consume: (res: Response) => Promise<T>,
  outbound: ResolvedOutbound = { mode: 'direct', proxy: null, reason: 'direct' },
) {
  const url = URL.parse(raw)
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port === '0') {
    throw new ProbeBlocked()
  }
  const dispatcher = await getHttpDispatcher(outbound, url, options.signal)
  try {
    const init: RequestInit & { dispatcher: Agent } = { ...options, redirect: 'manual', dispatcher }
    return await consume(await fetch(url, init))
  } finally {
    void dispatcher.destroy().catch(() => {})
  }
}
