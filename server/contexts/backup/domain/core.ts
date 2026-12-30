import { redactLogText } from '../../../secrets/crypto.js'
import { t } from '../../../i18n.js'

export type HeartbeatRow = {
  time: string
  monitor_id: number
  monitor_name: string
  status: number
  msg: string | null
  ping: number | null
}

/** BACKUP=0 / off / false / no 关掉定时任务；空串或未设算开启（默认开）。 */
export function scheduledEnabled(): boolean {
  const v = String(process.env.BACKUP ?? '').trim().toLowerCase()
  return !(v === '0' || v === 'off' || v === 'false' || v === 'no')
}

export function localEnabled(): boolean {
  return process.env.BACKUP !== '0'
}

export function backupHour(): number {
  const n = Number(process.env.BACKUP_HOUR ?? 3)
  return Number.isInteger(n) && n >= 0 && n <= 23 ? n : 3
}

export function msUntilBackup(now: Date): number {
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), backupHour())
  if (next <= now) {
    next.setDate(next.getDate() + 1)
    next.setHours(backupHour(), 0, 0, 0)
  }
  return next.getTime() - now.getTime()
}

// 保持 PG CLI 既有的零值回退与负数下限，最终取整同 pickExpired。
export function pgKeepCount(): number {
  return Math.max(1, Number(process.env.BACKUP_KEEP ?? 14) || 14)
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0')

export function stamp(d: Date): string {
  return String(d.getFullYear()) + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes())
}

export function backupFileName(d: Date): string {
  return 'pinfolio-' + stamp(d) + '.tar.gz'
}

export function isWeeklySnapshot(d: Date): boolean {
  return d.getDay() === 0
}

export function pgBackupFileName(d: Date): string {
  return 'pinfolio-pg-' + d.toISOString().replace(/[:.]/g, '-') + '.tar.gz'
}

const SQLITE_BACKUP_RE = /^pinfolio-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})\.tar\.gz$/
const PG_BACKUP_RE = /^pinfolio-pg-(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.tar\.gz$/

// SQLite 写本地时间，PG 写 UTC。按原格式回写，排除 Date 自动进位的非法日期和 24:00。
function backupTime(name: string): number | null {
  const local = SQLITE_BACKUP_RE.exec(name)
  if (local) {
    const [, year, month, day, hour, minute] = local
    const date = new Date(`${year}-${month}-${day}T${hour}:${minute}`)
    return backupFileName(date) === name ? date.getTime() : null
  }
  const pg = PG_BACKUP_RE.exec(name)
  if (!pg || pg[1].startsWith('0000')) return null
  const [, dateHour, minute, second, ms] = pg
  const date = new Date(`${dateHour}:${minute}:${second}.${ms}Z`)
  return Number.isFinite(date.getTime()) && pgBackupFileName(date) === name ? date.getTime() : null
}

const SAFE_BACKUP_NAME_RE = /^[A-Za-z0-9._-]+\.tar\.gz$/

export function isSafeBackupFileName(name: string): boolean {
  return SAFE_BACKUP_NAME_RE.test(name)
}

/** 只接受相对路径，禁止 .. / . / 空段 / 空字节 / 反斜杠 / 盘符 / 绝对路径 */
export function safeMember(name: string): boolean {
  if (!name || name.includes('\0') || name.startsWith('/') || name.includes('\\') || /^[A-Za-z]:/.test(name)) return false
  return !name.split('/').some((seg) => seg === '..' || seg === '.' || seg === '')
}

export function pickExpired(names: string[], keep: number, current?: string): string[] {
  keep = Math.floor(keep)
  if (!Number.isSafeInteger(keep) || keep <= 0) return []
  const backups = []
  for (const name of names) {
    const time = backupTime(name)
    if (time !== null) backups.push({ name, time })
  }
  // 本次发布占一个名额，即使时钟回拨也保留。无法确认新包时不清理。
  if (current !== undefined && !backups.some((b) => b.name === current)) return []
  if (backups.length <= keep) return []
  return backups.filter((b) => b.name !== current)
    .sort((a, b) => a.time - b.time || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .slice(0, backups.length - keep)
    .map((b) => b.name)
}

export function csvCell(v: unknown): string {
  if (v === null || v === undefined) return ''
  const s = String(v)
  if (/[",\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"'
  return s
}

export const HEARTBEAT_HEADER = 'time,monitor_id,monitor_name,status,msg,ping'
export const SERVICES_MEMBER = 'data/services.json'

export type ManifestLedger = {
  member: typeof SERVICES_MEMBER
  status: 'ok' | 'missing' | 'corrupted'
  source: string
  reason?: string
}

export type ManifestExternal = {
  driver: 'local' | 's3'
  credentialSource: 'env' | 'none'
  bucket?: string
  prefix?: string
  objects: Array<{ key: string; bytes: number; sha256: string | null }>
}

export type Manifest = {
  instanceId: string
  createdAt: string
  members: { name: string; size: number; sha256: string }[]
  ledger?: ManifestLedger
  external?: ManifestExternal
}

export function parseManifest(raw: string): Manifest {
  const parsed = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.members)) {
    throw new Error('members 字段缺失或不是数组')
  }
  return parsed as Manifest
}

export function heartbeatCsv(rows: HeartbeatRow[]): string {
  const lines = [HEARTBEAT_HEADER]
  for (const r of rows) {
    lines.push([csvCell(r.time), csvCell(r.monitor_id), csvCell(redactLogText(r.monitor_name)), csvCell(r.status), csvCell(redactLogText(r.msg)), csvCell(r.ping)].join(','))
  }
  return lines.join('\n') + '\n'
}

export function dayStamp(d: Date): string {
  return String(d.getFullYear()) + pad(d.getMonth() + 1) + pad(d.getDate())
}

// ---- 远端配置与上限 ----

export type RemoteType = 'mysql' | 'postgres'

export type RemoteConfig = {
  type: RemoteType
  host: string
  port: number
  database: string
  user: string
  password: string
  table: string
}

export type RemoteRow = { id: string; filename: string; created_at: string; size: number; sha256: string }

const TABLE_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
export const DEFAULT_TABLE = 'pinfolio_backups'
const REMOTE_HARD_MAX_MB = 1024

export function REMOTE_MAX_BYTES(): number {
  const mb = Number(process.env.BACKUP_REMOTE_MAX_MB ?? 512)
  if (!Number.isFinite(mb) || mb <= 0) return 512 * 1024 * 1024
  return Math.floor(Math.min(mb, REMOTE_HARD_MAX_MB) * 1024 * 1024)
}

export function normalizeConfig(input: Partial<RemoteConfig>): RemoteConfig {
  const type = input.type === 'postgres' ? 'postgres' : 'mysql'
  const host = String(input.host ?? '').trim()
  const database = String(input.database ?? '').trim()
  const user = String(input.user ?? '').trim()
  const table = String(input.table ?? DEFAULT_TABLE).trim() || DEFAULT_TABLE
  if (!host) throw new Error(t('地址不能为空'))
  if (!database) throw new Error(t('库名不能为空'))
  if (!user) throw new Error(t('用户名不能为空'))
  if (!TABLE_RE.test(table)) throw new Error(t('表名只能用字母、数字、下划线'))
  const defPort = type === 'postgres' ? 5432 : 3306
  const port = Number(input.port ?? defPort)
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(t('端口不对'))
  return { type, host, port, database, user, password: String(input.password ?? ''), table }
}
