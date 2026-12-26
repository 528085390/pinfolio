/**
 * PostgreSQL 连接配置解析与脱敏工具。
 * 严禁模块导入副作用；严禁在报错或日志中泄露明文密码或未脱敏的 DATABASE_URL。
 */

export type PgSslMode = 'disable' | 'require' | 'verify-ca' | 'verify-full' | 'no-verify'

export interface PgConfig {
  readonly connectionString?: string
  readonly host?: string
  readonly port?: number
  readonly database?: string
  readonly user?: string
  readonly password?: string
  readonly ssl?: false | { rejectUnauthorized: boolean }
  readonly sslMode?: PgSslMode
  readonly max: number
  readonly connectionTimeoutMillis: number
  readonly idleTimeoutMillis: number
  readonly statementTimeoutMillis: number
  readonly applicationName: string
  /** 可选启动参数，例如隔离测试 schema 使用 `-c search_path=...`。 */
  readonly options?: string
}

export const DEFAULT_PG_POOL_MAX = 15
export const DEFAULT_PG_CONNECTION_TIMEOUT_MS = 5000
export const DEFAULT_PG_IDLE_TIMEOUT_MS = 30000
export const DEFAULT_PG_STATEMENT_TIMEOUT_MS = 15000

const SENSITIVE_QUERY_KEYS = new Set(['password', 'pass', 'sslpassword', 'sslkey'])
const VALID_SSL_MODES = new Set<PgSslMode>([
  'disable',
  'require',
  'verify-ca',
  'verify-full',
  'no-verify',
])
const UNSUPPORTED_DOWNGRADE_SSL_MODES = new Set(['prefer', 'allow'])

function redactLibpqKeyValues(input: string): string {
  return input.replace(
    /\b(password|pass|sslpassword|sslkey)\s*=\s*(?:'(?:\\'|[^'])*'|"(?:\\"|[^"])*"|[^\s&]+)/gi,
    (_m, key: string) => `${key}=***`,
  )
}

/**
 * 脱敏 PostgreSQL 连接字符串中的密码与敏感查询参数，用于安全日志与错误消息。
 * 兼容标准 URI、含未编码 `@` 的畸形 URI（按最后一个 `@` 切分 authority）及 libpq `key=value` 格式。
 */
export function redactDatabaseUrl(rawUrl: string): string {
  const input = String(rawUrl ?? '').trim()
  if (!input) return ''
  try {
    const parsed = new URL(input)
    if (parsed.password) {
      parsed.password = '***'
    }
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        parsed.searchParams.set(key, '***')
      }
    }
    return parsed.toString()
  } catch {
    let out = input
    // 畸形 URI：按最后一个 '@' 切分 authority，防止密码中包含未编码 '@' 导致尾部泄露
    const schemeIdx = out.indexOf('://')
    if (schemeIdx !== -1) {
      const restStart = schemeIdx + 3
      const rest = out.slice(restStart)
      const qIdx = rest.search(/[?#]/)
      const slashIdx = rest.indexOf('/')
      const authorityEnd = [qIdx, slashIdx]
        .filter((i) => i !== -1)
        .reduce((min, cur) => Math.min(min, cur), rest.length)
      const authority = rest.slice(0, authorityEnd)
      const lastAt = authority.lastIndexOf('@')
      if (lastAt !== -1) {
        const userInfo = authority.slice(0, lastAt)
        const hostPart = authority.slice(lastAt + 1)
        const colonIdx = userInfo.indexOf(':')
        const redactedUserInfo = colonIdx !== -1 ? `${userInfo.slice(0, colonIdx)}:***` : userInfo
        out = `${out.slice(0, restStart)}${redactedUserInfo}@${hostPart}${rest.slice(authorityEnd)}`
      }
    }
    // 脱敏查询参数与 libpq key=value 格式
    out = out.replace(/([?&](?:password|pass|sslpassword|sslkey)=)([^&\s#]+)/gi, '$1***')
    out = redactLibpqKeyValues(out)
    return out
  }
}

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  name: string,
  allowZero = false,
): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const n = Number(raw.trim())
  const min = allowZero ? 0 : 1
  if (!Number.isInteger(n) || n < min) {
    throw new Error(`Invalid ${name}: expected integer >= ${min}`)
  }
  return n
}

function parseSslMode(raw: string | undefined): PgSslMode | undefined {
  if (!raw || raw.trim() === '') return undefined
  const mode = raw.trim().toLowerCase()
  if (UNSUPPORTED_DOWNGRADE_SSL_MODES.has(mode)) {
    throw new Error(
      `Unsupported PGSSLMODE "${mode}": node-postgres does not support silent TLS downgrade; use disable, no-verify, require, verify-ca, or verify-full`,
    )
  }
  if (!VALID_SSL_MODES.has(mode as PgSslMode)) {
    throw new Error(`Invalid PGSSLMODE: unsupported mode "${mode}"`)
  }
  return mode as PgSslMode
}

function sslConfigFromMode(mode: PgSslMode | undefined): false | { rejectUnauthorized: boolean } | undefined {
  if (!mode) return undefined
  if (mode === 'disable') return false
  if (mode === 'no-verify') return { rejectUnauthorized: false }
  // require / verify-ca / verify-full 均默认校验服务端证书，避免静默跳过校验
  return { rejectUnauthorized: true }
}

/**
 * 从环境变量显式解析 PG 连接配置。
 * 若传入 DATABASE_URL 则优先使用；离散 PGHOST/PGPORT/PGDATABASE/PGUSER/PGPASSWORD 仍作为缺省补充。
 */
export function resolvePgConfig(env: NodeJS.ProcessEnv = process.env): PgConfig {
  const connectionString = env.DATABASE_URL?.trim() || undefined

  let urlSslMode: PgSslMode | undefined
  if (connectionString) {
    try {
      const parsed = new URL(connectionString)
      const qSsl = parsed.searchParams.get('sslmode') ?? undefined
      if (qSsl) urlSslMode = parseSslMode(qSsl)
    } catch {
      throw new Error(`Invalid DATABASE_URL: ${redactDatabaseUrl(connectionString)}`)
    }
  }

  const sslMode = parseSslMode(env.PGSSLMODE) ?? urlSslMode
  const ssl = sslConfigFromMode(sslMode)

  const port = env.PGPORT?.trim()
    ? parsePositiveInt(env.PGPORT, 5432, 'PGPORT', false)
    : undefined
  if (port !== undefined && port > 65535) {
    throw new Error('Invalid PGPORT: expected 1..65535')
  }

  const max = parsePositiveInt(env.PG_POOL_MAX, DEFAULT_PG_POOL_MAX, 'PG_POOL_MAX')
  const connectionTimeoutMillis = parsePositiveInt(
    env.PG_CONNECTION_TIMEOUT_MS,
    DEFAULT_PG_CONNECTION_TIMEOUT_MS,
    'PG_CONNECTION_TIMEOUT_MS',
    true,
  )
  const idleTimeoutMillis = parsePositiveInt(
    env.PG_IDLE_TIMEOUT_MS,
    DEFAULT_PG_IDLE_TIMEOUT_MS,
    'PG_IDLE_TIMEOUT_MS',
    true,
  )
  const statementTimeoutMillis = parsePositiveInt(
    env.PG_STATEMENT_TIMEOUT_MS,
    DEFAULT_PG_STATEMENT_TIMEOUT_MS,
    'PG_STATEMENT_TIMEOUT_MS',
    true,
  )

  return {
    connectionString,
    host: env.PGHOST?.trim() || undefined,
    port,
    database: env.PGDATABASE?.trim() || undefined,
    user: env.PGUSER?.trim() || undefined,
    password: env.PGPASSWORD !== undefined ? env.PGPASSWORD : undefined,
    ssl,
    sslMode,
    max,
    connectionTimeoutMillis,
    idleTimeoutMillis,
    statementTimeoutMillis,
    applicationName: env.PGAPPNAME?.trim() || 'pinfolio',
  }
}

/**
 * 判断配置是否至少包含连接串或基本主机/数据库字段。
 */
export function hasPgConnectionTarget(config: PgConfig): boolean {
  return Boolean(config.connectionString || config.host || config.database)
}

/**
 * 返回可安全写入日志的脱敏配置摘要（不含明文密码）。
 */
export function describePgConfig(config: PgConfig): Record<string, unknown> {
  return {
    connectionString: config.connectionString ? redactDatabaseUrl(config.connectionString) : undefined,
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    hasPassword: Boolean(config.password),
    sslMode: config.sslMode,
    max: config.max,
    connectionTimeoutMillis: config.connectionTimeoutMillis,
    idleTimeoutMillis: config.idleTimeoutMillis,
    statementTimeoutMillis: config.statementTimeoutMillis,
    applicationName: config.applicationName,
  }
}
