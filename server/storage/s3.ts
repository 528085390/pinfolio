import { t } from '../i18n.js'
// S3 兼容对象存储客户端（OCI Object Storage / Cloudflare R2 / MinIO 都走这里）。
//
// 只实现附件要用的四个动作：put / get（可带 Range）/ head / delete。
// 路径风格 URL：<endpoint>/<bucket>/<key> —— OCI 的兼容端点就是按这个形态给的。
//
// 注意：这里**不重试**。附件上传失败要让用户立刻看到，静默重试只会在 1 GB 上耗时更久。

import { fetch } from 'undici'
import type { StorageConfig } from './config.js'
import { EMPTY_SHA256, sha256Hex, signRequest } from './sigv4.js'

export class S3Error extends Error {
  status: number
  code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'S3Error'
    this.status = status
    this.code = code
  }
}

export type S3GetResult = {
  status: number
  headers: Record<string, string>
  body: ReadableStream<Uint8Array> | null
}

export type S3PutOptions = {
  contentLength?: number
  payloadHash?: string
  now?: Date
}

export type S3Client = {
  bucket: string
  endpoint: string
  objectUrl(key: string): string
  putObject(
    key: string,
    body: Uint8Array | ReadableStream<Uint8Array> | NodeJS.ReadableStream,
    contentType: string,
    nowOrOpts?: Date | S3PutOptions,
  ): Promise<{ etag: string }>
  getObject(key: string, range?: string, now?: Date): Promise<S3GetResult>
  headObject(key: string, now?: Date): Promise<{ size: number; contentType: string } | null>
  deleteObject(key: string, now?: Date): Promise<void>
}

/** 逐段转义对象键（键是我们自己生成的 id.ext，这里只是防手滑） */
export function encodeKey(key: string): string {
  return String(key)
    .replace(/^\/+/, '')
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/')
}

function errorCodeFromXml(text: string): string {
  const m = /<Code>([^<]+)<\/Code>/.exec(text)
  return m ? m[1] : ''
}

function errorMessageFromXml(text: string): string {
  const m = /<Message>([^<]*)<\/Message>/.exec(text)
  return m ? m[1] : text.slice(0, 200)
}

const DEFAULT_TIMEOUT_MS = 120_000
/** 单对象 PUT 的总超时：最大 1 GB 要读完整个 body 才回包，别两分钟就掐断（30 分钟够慢网慢慢传） */
const PUT_TIMEOUT_MS = 30 * 60_000

export function createS3Client(cfg: StorageConfig, timeoutMs: number = DEFAULT_TIMEOUT_MS): S3Client {
  if (cfg.driver !== 's3') throw new Error('createS3Client 只接受 driver=s3 的配置')
  const endpoint = cfg.endpoint.replace(/\/+$/, '')
  const creds = {
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    region: cfg.region,
    service: 's3',
  }

  function objectUrl(key: string): string {
    return endpoint + '/' + cfg.bucket + '/' + encodeKey(key)
  }

  function signedHeaders(method: string, url: string, extra: Record<string, string>, payloadHash: string, now?: Date) {
    return signRequest({ method, url, headers: extra, payloadHash, credentials: creds, now }).headers
  }

  async function failed(res: { status: number; text(): Promise<string> }, what: string): Promise<never> {
    let text = ''
    try { text = await res.text() } catch { /* ignore */ }
    const code = errorCodeFromXml(text)
    const msg = errorMessageFromXml(text)
    throw new S3Error(res.status, code || 'S3Error', t('{what} 失败：{status}', { what, status: res.status }) + (code ? ' ' + code : '') + (msg ? ' ' + msg : ''))
  }

  return {
    bucket: cfg.bucket,
    endpoint,
    objectUrl,

    async putObject(key, body, contentType, nowOrOpts) {
      const url = objectUrl(key)
      const opts: S3PutOptions = nowOrOpts instanceof Date ? { now: nowOrOpts } : (nowOrOpts ?? {})
      const isBytes = body instanceof Uint8Array
      const hash = opts.payloadHash || (isBytes ? sha256Hex(body) : 'UNSIGNED-PAYLOAD')
      const headers = signedHeaders('PUT', url, { 'content-type': contentType }, hash, opts.now)
      if (!isBytes && typeof opts.contentLength === 'number' && Number.isFinite(opts.contentLength)) {
        headers['content-length'] = String(opts.contentLength)
      }
      const fetchInit: Record<string, unknown> = {
        method: 'PUT',
        headers,
        body,
        signal: AbortSignal.timeout(Math.max(timeoutMs, PUT_TIMEOUT_MS)),
      }
      if (!isBytes) fetchInit.duplex = 'half'
      try {
        const res = await fetch(url, fetchInit as any)
        if (!res.ok) await failed(res, t('上传对象'))
        return { etag: String(res.headers.get('etag') ?? '') }
      } finally {
        // H3：非字节流在 fetch 失败或未消费时确保句柄被关闭
        if (!isBytes) {
          const s = body as { destroy?: () => void; cancel?: () => Promise<void> }
          if (typeof s.destroy === 'function') {
            try { s.destroy() } catch { /* ignore */ }
          } else if (typeof s.cancel === 'function') {
            void s.cancel().catch(() => {})
          }
        }
      }
    },

    async getObject(key, range, now) {
      const url = objectUrl(key)
      const extra: Record<string, string> = {}
      // Range 不参与签名（未签名的头照样能发），省得为每种区间算一次签名
      if (range) extra['range'] = range
      const out: Record<string, string> = {}
      for (const [k, v] of Object.entries(extra)) if (k !== 'range') out[k] = v
      const headers = signedHeaders('GET', url, out, EMPTY_SHA256, now)
      if (range) headers['range'] = range
      // 超时只管「等响应头」这一段：1 GB 视频边下边看要几分钟到几十分钟，AbortSignal.timeout 挂在
      // fetch 上会在到点时把响应体也一并掐断。拿到响应头就清计时器，后面的流不设总时长上限。
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), timeoutMs)
      const res = await fetch(url, { method: 'GET', headers, signal: ac.signal }).finally(() => clearTimeout(timer))
      if (!res.ok && res.status !== 206) await failed(res, t('读取对象'))
      const h: Record<string, string> = {}
      res.headers.forEach((v, k) => { h[k.toLowerCase()] = v })
      return { status: res.status, headers: h, body: res.body as ReadableStream<Uint8Array> | null }
    },

    async headObject(key, now) {
      const url = objectUrl(key)
      const headers = signedHeaders('HEAD', url, {}, EMPTY_SHA256, now)
      const res = await fetch(url, { method: 'HEAD', headers, signal: AbortSignal.timeout(timeoutMs) })
      if (res.status === 404) return null
      if (!res.ok) await failed(res, t('查询对象'))
      return {
        size: Number(res.headers.get('content-length') ?? 0),
        contentType: String(res.headers.get('content-type') ?? ''),
      }
    },

    async deleteObject(key, now) {
      const url = objectUrl(key)
      const headers = signedHeaders('DELETE', url, {}, EMPTY_SHA256, now)
      const res = await fetch(url, { method: 'DELETE', headers, signal: AbortSignal.timeout(timeoutMs) })
      // 已经不在了也算删成功：清扫要能反复跑
      if (!res.ok && res.status !== 404) await failed(res, t('删除对象'))
    },
  }
}
