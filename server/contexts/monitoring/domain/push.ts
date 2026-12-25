// Push 心跳的纯校验与令牌工具（无数据库副作用，单测直接打这里）。
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

export const PUSH_MAX_MSG_LEN = 1000
export const PUSH_MAX_BODY_BYTES = 4096
export const PUSH_MIN_INTERVAL_MS = 1000
export const PUSH_TOKEN_MAX_LEN = 256
/** 进程内限流表的容量上限：正常按过期清理，极端时钟/高基数下按最旧淘汰 */
export const PUSH_MAX_RATE_ENTRIES = 1024

const UP = new Set(['1', 'up', 'ok', 'success'])
const DOWN = new Set(['0', 'down', 'fail', 'error'])

export type PushParse =
  | { ok: true; status: 0 | 1; ping: number | null; msg: string }
  | { ok: false; httpStatus: 400 | 413; msg: string }

/** 令牌只用于查库与哈希，长度设上限挡住超长路径（日志与响应永不回显令牌） */
export function isPushTokenWellFormed(token: string): boolean {
  const t = String(token ?? '').trim()
  return t.length > 0 && t.length <= PUSH_TOKEN_MAX_LEN
}

/** 拒绝直接提交 sha256: 哈希串冒充明文令牌 */
export function isPushTokenHashLiteral(token: string): boolean {
  return /^sha256:/i.test(String(token ?? ''))
}

/** 新令牌落库只存哈希；老库里明文 push_token 仍按原值查（兼容历史客户端） */
export function hashPushToken(token: string): string {
  return 'sha256:' + createHash('sha256').update(String(token)).digest('hex')
}

/** 恒定时间比对 Push 令牌（支持 sha256: 哈希存储与历史明文兼容，拒绝 sha256: 明文冒充） */
export function matchPushToken(submitted: string, storedToken: string): boolean {
  if (!submitted || submitted.length > PUSH_TOKEN_MAX_LEN || isPushTokenHashLiteral(submitted)) return false
  const stored = Buffer.from(String(storedToken), 'utf8')
  const expected = Buffer.from(
    String(storedToken).startsWith('sha256:') ? hashPushToken(submitted) : submitted,
    'utf8',
  )
  return stored.length === expected.length && timingSafeEqual(stored, expected)
}

/** 每项独立、可轮换的随机令牌（明文只通过一次性的签发接口返回） */
export function generatePushToken(): string {
  return 'pb_push_' + randomBytes(24).toString('base64url')
}

/**
 * 解析 Push 参数：状态枚举收窄，未知状态必须拒绝，消息长度设上限，ping 只接受非负有限数。
 */
export function parsePushPayload(input: {
  msg?: unknown
  status?: unknown
  ping?: unknown
  rawText?: string
}): PushParse {
  let msgParam = input.msg
  let statusParam = input.status
  let pingParam = input.ping

  if (input.rawText !== undefined) {
    const text = String(input.rawText).trim()
    if (Buffer.byteLength(text, 'utf8') > PUSH_MAX_BODY_BYTES) {
      return { ok: false, httpStatus: 413, msg: 'Message too long' }
    }
    if (msgParam === undefined && text) msgParam = text
  }

  let status: 0 | 1 = 1
  if (statusParam !== undefined) {
    const s = String(statusParam).trim().toLowerCase()
    if (DOWN.has(s)) status = 0
    else if (UP.has(s)) status = 1
    else return { ok: false, httpStatus: 400, msg: 'Invalid status' }
  }

  const pingRaw = pingParam === undefined || pingParam === null || pingParam === '' ? NaN : Number(pingParam)
  const ping = Number.isFinite(pingRaw) && pingRaw >= 0 && pingRaw <= 3_600_000 ? Math.round(pingRaw) : null

  const msgText = String(msgParam !== undefined ? msgParam : 'OK').trim()
  if (msgText.length > PUSH_MAX_MSG_LEN || Buffer.byteLength(msgText, 'utf8') > PUSH_MAX_BODY_BYTES) {
    return { ok: false, httpStatus: 400, msg: 'Message too long' }
  }
  return { ok: true, status, ping, msg: msgText }
}

/**
 * 写入时惰性清理限流表：先删掉已过期的条目，再按最旧淘汰确保不超过 maxEntries。
 */
export function pruneRateMap(
  map: Map<number, number>,
  now: number,
  minIntervalMs: number,
  maxEntries = PUSH_MAX_RATE_ENTRIES,
): void {
  for (const [id, at] of map) {
    if (now - at >= minIntervalMs) map.delete(id)
  }
  while (map.size > maxEntries) {
    let oldestId: number | null = null
    let oldestAt = Infinity
    for (const [id, at] of map) {
      if (at < oldestAt) { oldestAt = at; oldestId = id }
    }
    if (oldestId === null) break
    map.delete(oldestId)
  }
}
