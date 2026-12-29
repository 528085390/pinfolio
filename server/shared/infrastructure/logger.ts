import { redactDatabaseUrl } from '../../db/pg/config.js'
import { redactLogText } from '../../secrets/crypto.js'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'
export type LogFormat = 'json' | 'pretty'

export interface LogEntry {
  ts: string
  level: LogLevel
  event: string
  context?: string
  requestId?: string
  durationMs?: number
  result?: string
  [key: string]: unknown
}

export interface LoggerOptions {
  readonly context?: string
  readonly format?: LogFormat
  readonly minLevel?: LogLevel
  readonly write?: (line: string, entry: LogEntry) => void
  readonly nowIso?: () => string
}

export interface Logger {
  debug(event: string, fields?: Record<string, unknown>): void
  info(event: string, fields?: Record<string, unknown>): void
  warn(event: string, fields?: Record<string, unknown>): void
  error(event: string, fields?: Record<string, unknown>): void
  child(context: string, extraFields?: Record<string, unknown>): Logger
}

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
}

const SENSITIVE_KEY_RE =
  /^(?:password|passwd|pwd|passphrase|token|api[-_]?key|access[-_]?key|secret|authorization|private[-_]?key|ssh[-_]?private[-_]?key|cookie|set[-_]?cookie|session[-_]?token|bearer|credential|credentials|pb_session|sig|auth|key|session|proxy|lease[-_]?proof|leaseProof)$/i

const SENSITIVE_KEY_SUBSTR_RE =
  /(?:password|passwd|passphrase|secret|token|authorization|privatekey|private_key|cookie|api[-_]?key|access[-_]?key|credential|signature|proxyUrl|targetUrl|lease[-_]?proof|leaseProof)/i

const DATABASE_URL_RE = /\b(?:postgres(?:ql)?|mysql|redis|socks5h?|https?):\/\/[^\s"'<>]+/gi

const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,64}$/

export function resolveLogFormat(env: NodeJS.ProcessEnv = process.env): LogFormat {
  const raw = env.PINFOLIO_LOG_FORMAT?.trim().toLowerCase()
  return raw === 'pretty' ? 'pretty' : 'json'
}

export function resolveMinLogLevel(env: NodeJS.ProcessEnv = process.env): LogLevel {
  const raw = env.PINFOLIO_LOG_LEVEL?.trim().toLowerCase()
  if (raw === 'debug' || raw === 'info' || raw === 'warn' || raw === 'error') return raw
  return 'info'
}

export function isSafeRequestId(raw: string | undefined | null): raw is string {
  return typeof raw === 'string' && SAFE_REQUEST_ID_RE.test(raw)
}

export function sanitizeString(input: string): string {
  if (!input) return ''
  let s = redactLogText(input)
  s = s.replace(DATABASE_URL_RE, (match) => redactDatabaseUrl(match))
  return s
}

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key) || SENSITIVE_KEY_SUBSTR_RE.test(key)
}

export function sanitizeLogValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return sanitizeString(value)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value === 'bigint') return value.toString()
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? String(value) : value.toISOString()
  if (value instanceof Error) {
    const errObj: Record<string, unknown> = {
      name: sanitizeString(value.name),
      message: sanitizeString(value.message),
    }
    try {
      const code = (value as { code?: unknown }).code
      if (code !== undefined) errObj.code = sanitizeString(String(code))
    } catch {
      errObj.code = '[Unreadable]'
    }
    return errObj
  }
  if (typeof value !== 'object') return sanitizeString(String(value))
  if (depth >= 5) return '[Truncated]'
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return value.slice(0, 50).map((item) => {
        try {
          return sanitizeLogValue(item, depth + 1, seen)
        } catch {
          return '[Unreadable]'
        }
      })
    }

    const out: Record<string, unknown> = {}
    let keys: string[] = []
    try {
      keys = Object.keys(value as Record<string, unknown>)
    } catch {
      return '[Unreadable]'
    }
    for (const k of keys) {
      if (isSensitiveKey(k)) {
        out[k] = '***'
        continue
      }
      let v: unknown
      try {
        v = (value as Record<string, unknown>)[k]
      } catch {
        out[k] = '[Unreadable]'
        continue
      }
      if (v === undefined) continue
      if (/^(?:database[-_]?url|connection[-_]?string|dsn)$/i.test(k) && typeof v === 'string') {
        out[k] = sanitizeString(redactDatabaseUrl(v))
      } else {
        out[k] = sanitizeLogValue(v, depth + 1, seen)
      }
    }
    return out
  } finally {
    seen.delete(value)
  }
}

export function sanitizeLogFields(fields: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!fields) return {}
  return sanitizeLogValue(fields) as Record<string, unknown>
}

export function formatLogEntry(entry: LogEntry, format: LogFormat): string {
  if (format === 'pretty') {
    const parts: string[] = [entry.ts, entry.level.toUpperCase(), entry.event]
    if (entry.context) parts.push(`[${entry.context}]`)
    if (entry.requestId) parts.push(`req=${entry.requestId}`)
    if (entry.durationMs !== undefined) parts.push(`${entry.durationMs}ms`)
    if (entry.result !== undefined) parts.push(`result=${String(entry.result)}`)
    const extras: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(entry)) {
      if (k === 'ts' || k === 'level' || k === 'event' || k === 'context' || k === 'requestId' || k === 'durationMs' || k === 'result') {
        continue
      }
      extras[k] = v
    }
    const extraKeys = Object.keys(extras)
    if (extraKeys.length > 0) {
      parts.push(JSON.stringify(extras))
    }
    return parts.join(' ')
  }
  return JSON.stringify(entry)
}

function defaultWrite(line: string, entry: LogEntry): void {
  if (entry.level === 'error') {
    process.stderr.write(line + '\n')
  } else if (entry.level === 'warn') {
    process.stderr.write(line + '\n')
  } else {
    process.stdout.write(line + '\n')
  }
}

export function createLogger(opts: LoggerOptions = {}): Logger {
  const defaultContext = opts.context
  const nowIso = opts.nowIso ?? (() => new Date().toISOString())
  const write = opts.write ?? defaultWrite

  const emit = (level: LogLevel, event: string, fields?: Record<string, unknown>, extra?: Record<string, unknown>): void => {
    const minLevel = opts.minLevel ?? resolveMinLogLevel()
    if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[minLevel]) return
    const format = opts.format ?? resolveLogFormat()
    const merged: Record<string, unknown> = {
      ...(extra ? sanitizeLogFields(extra) : {}),
      ...(fields ? sanitizeLogFields(fields) : {}),
    }
    const entry: LogEntry = {
      ts: nowIso(),
      level,
      event: sanitizeString(event),
      ...(defaultContext ? { context: sanitizeString(defaultContext) } : {}),
      ...merged,
    }
    if (entry.context === undefined && defaultContext) {
      entry.context = sanitizeString(defaultContext)
    }
    const line = formatLogEntry(entry, format)
    try {
      write(line, entry)
    } catch {
      // 日志输出失败绝不影响业务主流程
    }
  }

  const makeLogger = (context?: string, extraFields?: Record<string, unknown>): Logger => {
    const scoped = (level: LogLevel, event: string, fields?: Record<string, unknown>) => {
      const mergedExtra = context ? { context, ...extraFields } : extraFields
      emit(level, event, fields, mergedExtra)
    }
    return {
      debug: (event, fields) => scoped('debug', event, fields),
      info: (event, fields) => scoped('info', event, fields),
      warn: (event, fields) => scoped('warn', event, fields),
      error: (event, fields) => scoped('error', event, fields),
      child: (subContext, childExtra) =>
        makeLogger(
          context ? `${context}.${subContext}` : subContext,
          extraFields || childExtra ? { ...extraFields, ...childExtra } : undefined,
        ),
    }
  }

  return makeLogger(defaultContext)
}

export const logger = createLogger({ context: 'pinfolio' })

/**
 * 截断并脱敏 SQL 文本前缀，仅供慢查询日志使用（绝不附加参数值）。
 */
export function summarizeSql(sql: string, maxLen = 120): string {
  const collapsed = String(sql ?? '').replace(/\s+/g, ' ').trim()
  const truncated = collapsed.length > maxLen ? collapsed.slice(0, maxLen) + '...' : collapsed
  return sanitizeString(truncated)
}
