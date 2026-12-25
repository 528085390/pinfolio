import { t } from '../../../i18n.js'
import { normalizeProxy } from './proxy.js'
import type { AccountInput, MailAccountPublic, MailAccountRow, NormalizedAccountInput, Security } from './types.js'

export function publicAccount(row: MailAccountRow): MailAccountPublic {
  const { password, passwordError, ...rest } = row
  return { ...rest, hasPassword: !!password, passwordError: !!passwordError }
}

export function sameMailboxIdentity(
  a: Pick<MailAccountRow, 'host' | 'port' | 'username' | 'email'>,
  b: Pick<MailAccountRow, 'host' | 'port' | 'username' | 'email'>,
): boolean {
  return a.host.toLowerCase() === b.host.toLowerCase() &&
    a.port === b.port &&
    a.username === b.username &&
    a.email === b.email
}

export function normalizeAccountInput(
  body: AccountInput,
): { value: NormalizedAccountInput } | { error: string } {
  const host = String(body.host ?? '').trim()
  const username = String(body.username ?? '').trim()
  const port = Number(body.port ?? 993)
  const security = String(body.security ?? 'ssl').toLowerCase()
  const label = String(body.label ?? '').trim()
  const email = String(body.email ?? '').trim()
  const password = body.password === undefined ? undefined : String(body.password)
  const proxy: { value: string | undefined } | { error: string } =
    body.proxy === undefined ? { value: undefined } : normalizeProxy(body.proxy)
  if ('error' in proxy) return { error: proxy.error }
  const enabled = body.enabled === undefined ? 1 : (body.enabled === true || body.enabled === 1 || body.enabled === '1' ? 1 : 0)
  const sort = Number(body.sort ?? 0)

  if (!host) return { error: t('请填写 IMAP 服务器地址') as string }
  if (!/^[a-zA-Z0-9.\-_:\[\]]+$/.test(host)) return { error: t('服务器地址格式不正确') as string }
  if (!username) return { error: t('请填写用户名') as string }
  if (!Number.isFinite(port) || port < 1 || port > 65535) return { error: t('端口必须是 1-65535 之间的数字') as string }
  if (security !== 'ssl' && security !== 'starttls' && security !== 'none') {
    return { error: t('加密方式只能是 SSL/TLS、STARTTLS 或（调试用）不加密') as string }
  }
  return {
    value: {
      host,
      username,
      port,
      security: security as Security,
      label,
      email,
      password,
      proxy: proxy.value,
      enabled,
      sort: Number.isFinite(sort) ? sort : 0,
    },
  }
}
