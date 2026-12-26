import { t } from '../../../i18n.js'
import { once } from 'node:events'
import net from 'node:net'
import tls from 'node:tls'
import dns from 'node:dns'
import { SocksClient } from 'socks'
import { ProxyAgent, Agent } from 'undici'
import { assertSocksProxy } from '../domain/outbound.js'
import type { ResolvedOutbound } from '../domain/types.js'

/**
 * Establish a connected TCP socket through a SOCKS5 proxy tunnel.
 */
export async function createSocksSocket(
  proxyUrl: string,
  targetHost: string,
  targetPort: number,
  timeoutMs: number = 10000,
  signal?: AbortSignal,
): Promise<net.Socket> {
  const normalized = assertSocksProxy(proxyUrl)
  const url = new URL(normalized)
  const protocol = url.protocol.replace(':', '').toLowerCase()

  const port = parseInt(url.port, 10)
  if (isNaN(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid proxy port: ${url.port}`)
  }

  const proxy: any = {
    host: url.hostname,
    port,
    type: 5,
  }

  if (url.username || url.password) {
    proxy.userId = decodeURIComponent(url.username || '')
    proxy.password = decodeURIComponent(url.password || '')
  }

  let destination = { host: targetHost, port: targetPort }
  if (protocol === 'socks5') {
    const { address } = await dns.promises.lookup(targetHost, { family: 0 })
    destination = { host: address, port: targetPort }
  }

  // SOCKS 握手期间也要能取消连接，试测自行持有传给库的 socket。
  let transport: net.Socket | undefined
  try {
    if (signal) {
      signal.throwIfAborted()
      transport = net.createConnection({ host: proxy.host, port, signal })
      await once(transport, 'connect')
      signal.throwIfAborted()
    }
    const { socket } = await SocksClient.createConnection({
      existing_socket: transport,
      proxy,
      destination,
      command: 'connect',
      timeout: timeoutMs,
    })
    return socket
  } catch (e: any) {
    transport?.destroy()
    const message = e?.message || String(e)
    if (e?.code === 'ETIMEDOUT' || /timed?\s*out/i.test(message)) {
      throw new Error(t('代理不可用：{protocol} {host}:{port} 连接超时（{timeoutMs}ms）', { protocol, host: proxy.host, port: proxy.port, timeoutMs }))
    }
    throw new Error(t('代理不可用：{protocol} {host}:{port} {message}', { protocol, host: proxy.host, port: proxy.port, message }))
  }
}

/**
 * Get HTTP dispatcher (undici Agent or ProxyAgent) for native fetch based on resolved outbound.
 */
export function getHttpDispatcher(outbound: ResolvedOutbound, timeoutMs = 15000, signal?: AbortSignal) {
  if (outbound.mode !== 'proxy') {
    return undefined
  }
  const raw = String(outbound.proxy ?? '').trim()
  if (!raw) {
    throw new Error(t('出站模式为「代理」但还没有配置代理服务器，已阻止直连（请检查 设置 → 出站模式）'))
  }
  let protocol: string
  try {
    protocol = new URL(raw).protocol.toLowerCase()
  } catch {
    throw new Error(t('出站模式为「代理」但代理地址无效，已阻止直连（请检查 设置 → 出站模式）'))
  }
  if (protocol === 'socks5:' || protocol === 'socks5h:') {
    const connector: any = (opts: any, cb: any) => {
      createSocksSocket(raw, opts.hostname, parseInt(opts.port, 10) || (opts.protocol === 'https:' ? 443 : 80), Math.min(timeoutMs, 15000), signal)
        .then((sock) => {
          if (opts.protocol === 'https:') {
            const tlsSocket = tls.connect({
              socket: sock,
              servername: opts.servername || opts.hostname,
            })
            tlsSocket.on('error', (err) => cb(err, null))
            tlsSocket.on('secureConnect', () => cb(null, tlsSocket))
          } else {
            cb(null, sock)
          }
        })
        .catch((err) => cb(err, null))
    }

    return new Agent({
      connect: connector,
    })
  }

  if (protocol === 'http:' || protocol === 'https:') {
    return new ProxyAgent(raw)
  }
  throw new Error(t('出站模式为「代理」但不支持协议 {protocol}（支持 socks5h / socks5 / http / https），已阻止直连', { protocol: protocol.replace(':', '') }))
}
