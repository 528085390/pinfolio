// 本机文件目的地：把备份包流式写到 data/backups/，原子发布并单存清单，按份数保留。
import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { createGzip, gunzipSync, gzipSync } from 'node:zlib'
import { DATA_DIR } from '../db.js'
import { collectEntries, collectStreamEntries, readHeartbeats, type Manifest } from './collect.js'
import { backupFileName, dayStamp, heartbeatCsv, isWeeklySnapshot, pickExpired } from './core.js'
import { createTar, readManifestEntryFromTarGz, readTar, writeTarStream } from './tar.js'

export const BACKUP_DIR = process.env.BACKUP_DIR ? resolve(process.env.BACKUP_DIR) : join(DATA_DIR, 'backups')
export const AUDIT_DIR = join(DATA_DIR, 'audit')
export const KEEP = Number(process.env.BACKUP_KEEP ?? 14)

export type LocalBackup = { name: string; size: number; mtime: string }
export type BuiltPackageFile = {
  name: string
  tmpFile: string
  size: number
  sha256: string
  manifest: Manifest
  cleanup(): void
}

function ensure(dir: string) {
  mkdirSync(dir, { recursive: true })
}

function manifestSidecar(name: string): string | null {
  const p = safePath(name)
  return p ? p + '.manifest.json' : null
}

/** 当天心跳单独归档（不受 14 份限制；Kuma 只留 365 天，长期审计靠它） */
export function archiveHeartbeats(day: Date, opts?: { overwrite?: boolean }): string | null {
  const beats = readHeartbeats(day)
  if (!beats.length) return null
  ensure(AUDIT_DIR)
  const file = join(AUDIT_DIR, 'heartbeats-' + dayStamp(day) + '.csv.gz')
  if (existsSync(file) && !opts?.overwrite) return file // 默认一天只写一次；补归档完整自然日时传 overwrite: true 原子覆盖
  const tmp = join(AUDIT_DIR, '.tmp-hb-' + process.pid + '-' + randomUUID() + '.csv.gz')
  try {
    writeFileSync(tmp, gzipSync(Buffer.from(heartbeatCsv(beats))))
    renameSync(tmp, file)
  } catch (err) {
    try { rmSync(tmp, { force: true }) } catch { /* ignore */ }
    throw err
  }
  return file
}

/**
 * 流式打好一个备份包到唯一临时文件（B5）：边打包边 gzip 压缩边计算 sha256，
 * 全程不把数据库与大附件整份装进内存。
 */
export async function buildPackageFile(db: DatabaseSync, date: Date, instanceId: string): Promise<BuiltPackageFile> {
  ensure(BACKUP_DIR)
  const name = backupFileName(date)
  const tmpFile = join(BACKUP_DIR, '.tmp-' + process.pid + '-' + randomUUID() + '.tar.gz')
  const { entries, manifest, cleanup: cleanupSnapshot } = await collectStreamEntries({
    db,
    date,
    instanceId,
    includeKuma: isWeeklySnapshot(date),
  })

  const cleanup = () => {
    try { rmSync(tmpFile, { force: true }) } catch { /* ignore */ }
  }

  const gzip = createGzip({ level: 6 })
  const ws = createWriteStream(tmpFile, { flags: 'wx' })
  const hash = createHash('sha256')
  let size = 0

  const finishPromise = new Promise<void>((resolve, reject) => {
    ws.once('error', reject)
    gzip.once('error', reject)
    ws.once('close', () => resolve())
  })
  // H4：预注册 rejection 处理，防止 writeTarStream 先抛错时 finishPromise 变 unhandledRejection 崩掉 Node 24
  void finishPromise.catch(() => {})

  gzip.on('data', (chunk: Buffer) => {
    hash.update(chunk)
    size += chunk.length
  })
  gzip.pipe(ws)

  try {
    await writeTarStream(entries, gzip)
    gzip.end()
    await finishPromise
    return { name, tmpFile, size, sha256: hash.digest('hex'), manifest, cleanup }
  } catch (err) {
    gzip.destroy()
    await new Promise<void>((r) => {
      if (ws.closed) return r()
      ws.once('close', () => r())
      ws.once('error', () => r())
      try { ws.destroy() } catch { r() }
      setTimeout(r, 500).unref?.()
    })
    cleanup()
    throw err
  } finally {
    cleanupSnapshot()
  }
}

/** 原子发布本机备份包并单存清单文件（查看清单无需解整包） */
export function publishLocal(pkg: Pick<BuiltPackageFile, 'name' | 'tmpFile' | 'size' | 'manifest'>): { file: string; size: number } {
  ensure(BACKUP_DIR)
  const file = join(BACKUP_DIR, pkg.name)
  renameSync(pkg.tmpFile, file)
  try {
    writeFileSync(file + '.manifest.json', JSON.stringify(pkg.manifest, null, 2), 'utf8')
  } catch { /* 边车清单写失败不影响主包，读取时会流式回退解析 */ }
  return { file, size: pkg.size }
}

/** 打好一个备份包（内存版，保留给已有单测/工具） */
export async function buildPackage(db: DatabaseSync, date: Date, instanceId: string): Promise<{ name: string; data: Buffer; manifest: Manifest }> {
  const { entries, manifest } = await collectEntries({ db, date, instanceId, includeKuma: isWeeklySnapshot(date) })
  const data = gzipSync(createTar(entries), { level: 6 })
  return { name: backupFileName(date), data, manifest }
}

/** 写成本机文件 */
export function writeLocal(pkg: { name: string; data: Buffer; manifest?: Manifest }): { file: string; size: number } {
  ensure(BACKUP_DIR)
  const file = join(BACKUP_DIR, pkg.name)
  const tmp = join(BACKUP_DIR, '.tmp-' + process.pid + '-' + randomUUID() + '.tar.gz')
  writeFileSync(tmp, pkg.data)
  renameSync(tmp, file)
  if (pkg.manifest) {
    try { writeFileSync(file + '.manifest.json', JSON.stringify(pkg.manifest, null, 2), 'utf8') } catch { /* ignore */ }
  }
  return { file, size: pkg.data.length }
}

export function listLocal(): LocalBackup[] {
  if (!existsSync(BACKUP_DIR)) return []
  return readdirSync(BACKUP_DIR)
    .filter((n) => n.endsWith('.tar.gz') && !n.startsWith('.'))
    .map((name) => {
      const st = statSync(join(BACKUP_DIR, name))
      return { name, size: st.size, mtime: st.mtime.toISOString() }
    })
    .sort((a, b) => (a.name < b.name ? 1 : -1))
}

/**
 * 异步读一份备份包的 manifest（B5）：
 * 优先读单存的 .manifest.json（O(1)），旧包无边车则流式只解第一个成员。
 */
export async function readManifestAsync(name: string): Promise<Manifest | null> {
  const sidecar = manifestSidecar(name)
  if (sidecar && existsSync(sidecar)) {
    try { return JSON.parse(readFileSync(sidecar, 'utf8')) as Manifest } catch { /* fall back to archive */ }
  }
  const p = safePath(name)
  if (!p || !existsSync(p)) return null
  try {
    const raw = await readManifestEntryFromTarGz(p)
    return raw ? (JSON.parse(raw) as Manifest) : null
  } catch {
    return null
  }
}

/** 同步读清单（保留给同步调用方） */
export function readManifest(name: string): Manifest | null {
  const sidecar = manifestSidecar(name)
  if (sidecar && existsSync(sidecar)) {
    try { return JSON.parse(readFileSync(sidecar, 'utf8')) as Manifest } catch { /* ignore */ }
  }
  const p = safePath(name)
  if (!p || !existsSync(p)) return null
  try {
    const entries = readTar(gunzipSync(readFileSync(p)))
    const m = entries.find((e) => e.name === 'manifest.json')
    return m ? (JSON.parse(m.data.toString('utf8')) as Manifest) : null
  } catch {
    return null
  }
}

export function backupPath(name: string): string | null {
  return safePath(name)
}

/** 只认备份目录里的普通文件名，防 ../ 越界 */
function safePath(name: string): string | null {
  if (!/^[A-Za-z0-9._-]+\.tar\.gz$/.test(name)) return null
  return join(BACKUP_DIR, name)
}

export function deleteLocal(name: string): boolean {
  const p = safePath(name)
  if (!p || !existsSync(p)) return false
  unlinkSync(p)
  const sidecar = p + '.manifest.json'
  if (existsSync(sidecar)) {
    try { unlinkSync(sidecar) } catch { /* ignore */ }
  }
  return true
}

/** 超出保留份数的删掉（返回删掉的文件名） */
export function pruneLocal(keep = KEEP): string[] {
  const expired = pickExpired(listLocal().map((b) => b.name), keep)
  for (const name of expired) deleteLocal(name)
  return expired
}
