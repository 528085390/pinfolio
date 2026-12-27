import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { createGzip, gunzipSync, gzipSync } from 'node:zlib'
import { DATA_DIR } from '../../../db.js'
import { backupFileName, dayStamp, heartbeatCsv, isSafeBackupFileName, isWeeklySnapshot, type Manifest } from '../domain/core.js'
import type { BackupLocalStoragePort, BuiltPackageFile, LocalBackup } from '../domain/repositories.js'
import { collectEntries, collectStreamEntries, readHeartbeats } from './collect.js'
import { pruneBackupDir } from './local-retention.js'
import { createTar, readManifestEntryFromTarGz, readTar, writeTarStream } from './tar.js'

export const BACKUP_DIR = process.env.BACKUP_DIR ? resolve(process.env.BACKUP_DIR) : join(DATA_DIR, 'backups')
export const AUDIT_DIR = join(DATA_DIR, 'audit')
export const KEEP = Number(process.env.BACKUP_KEEP ?? 14)

export type { LocalBackup, BuiltPackageFile }

function ensure(dir: string) {
  mkdirSync(dir, { recursive: true })
}

function safePath(name: string): string | null {
  if (!isSafeBackupFileName(name)) return null
  return join(BACKUP_DIR, name)
}

function manifestSidecar(name: string): string | null {
  const p = safePath(name)
  return p ? p + '.manifest.json' : null
}

export function archiveHeartbeats(day: Date, opts?: { overwrite?: boolean }): string | null {
  const beats = readHeartbeats(day)
  if (!beats.length) return null
  ensure(AUDIT_DIR)
  const file = join(AUDIT_DIR, 'heartbeats-' + dayStamp(day) + '.csv.gz')
  if (existsSync(file) && !opts?.overwrite) return file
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
  // H4：预注册 rejection 处理，防止 writeTarStream 先抛错时 finishPromise 变 unhandledRejection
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

export function publishLocal(pkg: Pick<BuiltPackageFile, 'name' | 'tmpFile' | 'size' | 'manifest'>): { file: string; size: number } {
  ensure(BACKUP_DIR)
  const file = join(BACKUP_DIR, pkg.name)
  renameSync(pkg.tmpFile, file)
  try {
    writeFileSync(file + '.manifest.json', JSON.stringify(pkg.manifest, null, 2), 'utf8')
  } catch { /* ignore */ }
  return { file, size: pkg.size }
}

export async function buildPackage(db: DatabaseSync, date: Date, instanceId: string): Promise<{ name: string; data: Buffer; manifest: Manifest }> {
  const { entries, manifest } = await collectEntries({ db, date, instanceId, includeKuma: isWeeklySnapshot(date) })
  const data = gzipSync(createTar(entries), { level: 6 })
  return { name: backupFileName(date), data, manifest }
}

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
  return readdirSync(BACKUP_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.tar.gz') && !entry.name.startsWith('.'))
    .map(({ name }) => {
      const st = statSync(join(BACKUP_DIR, name))
      return { name, size: st.size, mtime: st.mtime.toISOString() }
    })
    .sort((a, b) => (a.name < b.name ? 1 : -1))
}

export async function readManifestAsync(name: string): Promise<Manifest | null> {
  const sidecar = manifestSidecar(name)
  if (sidecar && existsSync(sidecar)) {
    try { return JSON.parse(readFileSync(sidecar, 'utf8')) as Manifest } catch { /* fall back */ }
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

export function pruneLocal(keep = KEEP, current?: string): string[] {
  return pruneBackupDir(BACKUP_DIR, keep, current)
}

export class LocalBackupStorageAdapter implements BackupLocalStoragePort {
  constructor(private readonly db: DatabaseSync) {}

  archiveHeartbeats(day: Date, opts?: { overwrite?: boolean }): string | null {
    return archiveHeartbeats(day, opts)
  }

  buildPackageFile(date: Date, instanceId: string): Promise<BuiltPackageFile> {
    return buildPackageFile(this.db, date, instanceId)
  }

  publishLocal(pkg: Pick<BuiltPackageFile, 'name' | 'tmpFile' | 'size' | 'manifest'>): { file: string; size: number } {
    return publishLocal(pkg)
  }

  pruneLocal(keep?: number, current?: string): string[] {
    return pruneLocal(keep, current)
  }

  listLocal(): LocalBackup[] {
    return listLocal()
  }

  readManifestAsync(name: string): Promise<Manifest | null> {
    return readManifestAsync(name)
  }

  backupPath(name: string): string | null {
    return backupPath(name)
  }

  exists(filePath: string): boolean {
    return existsSync(filePath)
  }

  readFileBytes(filePath: string): Buffer {
    return readFileSync(filePath)
  }

  writeDownloadedBackup(targetPath: string, data: Buffer): void {
    writeFileSync(targetPath, data)
  }

  deleteLocal(name: string): boolean {
    return deleteLocal(name)
  }

  keepCount(): number {
    return KEEP
  }
}
