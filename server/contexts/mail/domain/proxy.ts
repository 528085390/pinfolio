import { t } from '../../../i18n.js'

export const PROXY_SCHEMES = ['socks', 'socks5', 'socks4', 'socks4a', 'http', 'https']

export function normalizeProxy(raw: unknown): { value: string } | { error: string } {
  const text = String(raw ?? '').trim()
  if (!text) return { value: '' }
  let url: URL
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : 'socks5://' + text)
  } catch {
    return { error: t('代理地址格式不对，应形如 socks5://127.0.0.1:10808') }
  }
  const scheme = url.protocol.replace(/:$/, '').toLowerCase()
  if (!PROXY_SCHEMES.includes(scheme)) {
    return { error: t('代理只支持 socks5 / socks4 / socks4a / socks / http / https') }
  }
  if (!url.hostname) return { error: t('代理地址缺少主机名') }
  if (url.pathname && url.pathname !== '/') return { error: t('代理地址不要带路径') }
  if (url.port && !(Number(url.port) >= 1 && Number(url.port) <= 65535)) {
    return { error: t('代理端口必须是 1-65535 之间的数字') }
  }
  const auth = url.username
    ? url.username + (url.password ? ':' + url.password : '') + '@'
    : ''
  return { value: scheme + '://' + auth + url.hostname + (url.port ? ':' + url.port : '') }
}
