import { t } from '../../../i18n.js'
/**
 * 观测台「全局出站模式」的读侧视图 / 写回构造 / 回读比对 —— 全是纯函数。
 */

export const MODE_KEY = 'monitorOutboundMode'
export const PROXY_KEY = 'monitorOutboundProxy'
export const AT_KEY = 'monitorOutboundChangedAt'

export type ProxyView = { protocol: string; host: string; port: number; username: string; hasPassword: boolean }
export type OutboundView = { mode: 'direct' | 'proxy'; proxy: ProxyView | null; changedAt: string | null }

const asRecord = (v: unknown): Record<string, any> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : null

export function maskProxy(raw: Record<string, any>): ProxyView {
  const port = Number(raw.port)
  const out: ProxyView = {
    protocol: typeof raw.protocol === 'string' && raw.protocol ? raw.protocol : 'socks5h',
    host: typeof raw.host === 'string' ? raw.host : '',
    port: Number.isInteger(port) ? port : 0,
    username: typeof raw.username === 'string' ? raw.username : '',
    hasPassword: false,
  }
  if (typeof raw.password === 'string') out.hasPassword = raw.password.length > 0
  else if (typeof raw.hasPassword === 'boolean') out.hasPassword = raw.hasPassword
  return out
}

export function viewOf(settings: unknown): OutboundView {
  const s = asRecord(settings) ?? {}
  const rawProxy = asRecord(s[PROXY_KEY])
  const changedAt = s[AT_KEY]
  return {
    mode: s[MODE_KEY] === 'proxy' ? 'proxy' : 'direct',
    proxy: rawProxy ? maskProxy(rawProxy) : null,
    changedAt: typeof changedAt === 'string' && changedAt ? changedAt : null,
  }
}

export function buildProxyWrite(rawCurrent: unknown, validated: Record<string, any>): Record<string, any> {
  const cur = asRecord(rawCurrent) ?? {}
  const out: Record<string, any> = {
    protocol: validated.protocol,
    host: validated.host,
    port: validated.port,
  }
  for (const k of ['username', 'password']) {
    if (Object.prototype.hasOwnProperty.call(validated, k)) out[k] = validated[k]
    else if (typeof cur[k] === 'string') out[k] = cur[k]
  }
  return out
}

export function proxySummary(raw: unknown) {
  const p = asRecord(raw) ?? {}
  const port = Number(p.port)
  return {
    protocol: typeof p.protocol === 'string' ? p.protocol : '',
    host: typeof p.host === 'string' ? p.host : '',
    port: Number.isInteger(port) ? port : 0,
    username: typeof p.username === 'string' ? p.username : '',
    hasPassword: typeof p.password === 'string' ? p.password.length > 0 : p.hasPassword === true,
  }
}

export function diffWritten(
  intended: { mode: string; changedAt: string; proxy?: Record<string, any> },
  after: Record<string, any>,
): string[] {
  const diffs: string[] = []
  const modeNow = after[MODE_KEY] === 'proxy' ? 'proxy' : 'direct'
  if (modeNow !== intended.mode) diffs.push(t('出站模式：期望 {expected}，实际 {actual}', { expected: intended.mode, actual: modeNow }))

  const atNow = typeof after[AT_KEY] === 'string' ? after[AT_KEY] : ''
  if (atNow !== intended.changedAt) diffs.push(t('改动时间：期望 {expected}，实际 {actual}', { expected: intended.changedAt, actual: (atNow || t('(空)')) }))

  if (intended.proxy) {
    const want = proxySummary(intended.proxy)
    const got = proxySummary(after[PROXY_KEY])
    if (got.protocol !== want.protocol) diffs.push(t('代理协议：期望 {expected}，实际 {actual}', { expected: want.protocol, actual: got.protocol }))
    if (got.host !== want.host) diffs.push(t('代理主机：期望 {expected}，实际 {actual}', { expected: want.host, actual: got.host }))
    if (got.port !== want.port) diffs.push(t('代理端口：期望 {expected}，实际 {actual}', { expected: want.port, actual: got.port }))
    if (Object.prototype.hasOwnProperty.call(intended.proxy, 'username') && got.username !== want.username) {
      diffs.push(t('代理账号：与写回的期望不一致'))
    }
    if (Object.prototype.hasOwnProperty.call(intended.proxy, 'password') && got.hasPassword !== want.hasPassword) {
      diffs.push(want.hasPassword ? t('代理密码：期望有，实际没有') : t('代理密码：期望没有，实际有'))
    }
  }
  return diffs
}
