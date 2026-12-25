/**
 * 生成可安全粘贴到终端的 SSH 命令（纯函数）：
 * - 过滤 ASCII 控制字符（防换行注入）
 * - 只允许简单安全主机名/IP/IPv6 直接裸写，其余统一 POSIX 单引号转义
 * - 以 `-` 开头的目标一律拒绝对话式参数注入（返回空串）
 */
const SAFE_HOST_RE = /^[A-Za-z0-9._:-]+$/
const SAFE_USER_RE = /^[A-Za-z0-9._-]+$/

function stripCtl(raw: string): string {
  return String(raw ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim()
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export function buildSshCommand(address: string, user?: string): string {
  const host = stripCtl(address)
  if (!host || host.startsWith('-')) return ''
  const u = stripCtl(user ?? '')
  if (u && u.startsWith('-')) return ''

  const target = u ? `${u}@${host}` : host
  const safeHost = SAFE_HOST_RE.test(host) && (!u || SAFE_USER_RE.test(u))
  return `ssh ${safeHost ? target : shellQuote(target)}`
}
