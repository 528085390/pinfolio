import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { backup as sqliteBackup, type DatabaseSync } from 'node:sqlite'
import { gzipSync } from 'node:zlib'
import { verifyEventSnapshot } from '../../../schema/events.js'
import { verifyRelationSnapshot } from '../../../schema/relations.js'
import { verifyEventWebhooksSnapshot } from '../../../schema/event-webhooks.js'
import { verifyProjectSnapshot } from '../../../schema/projects.js'
import { verifyTaskSnapshot } from '../../../schema/tasks.js'
import { DATA_DIR, db as defaultDb } from '../../../db.js'
import { readServicesLedger } from '../../../services/store.js'
import { storage } from '../../../storage/index.js'
import { dayStamp, heartbeatCsv, SERVICES_MEMBER, type HeartbeatRow, type Manifest, type ManifestExternal, type ManifestLedger } from '../domain/core.js'
import { fileHashAndSize, ROOT_CONFIGS } from './files-meta.js'
import { resolveConfigPaths } from './config-paths.js'
import type { StreamTarEntry, TarEntry } from './tar.js'

export { fileHashAndSize, resolveConfigPaths, ROOT_CONFIGS, SERVICES_MEMBER }
export type { Manifest, ManifestLedger, ManifestExternal }

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex')

export async function snapshotDb(db: DatabaseSync, target: string): Promise<void> {
  verifyTaskSnapshot(db)
  verifyProjectSnapshot(db)
  verifyEventSnapshot(db)
  verifyEventWebhooksSnapshot(db)
  verifyRelationSnapshot(db)
  await sqliteBackup(db, target)
}

export function readHeartbeats(day: Date, targetDb: DatabaseSync = defaultDb): HeartbeatRow[] {
  const start = new Date(day.getFullYear(), day.getMonth(), day.getDate()).toISOString()
  const end = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).toISOString()
  try {
    return targetDb
      .prepare(
        'SELECT h.time, h.monitor_id, m.name AS monitor_name, h.status, h.msg, h.ping ' +
          'FROM heartbeats h LEFT JOIN monitors m ON m.id = h.monitor_id ' +
          'WHERE h.time >= ? AND h.time < ? ORDER BY h.time',
      )
      .all(start, end) as HeartbeatRow[]
  } catch {
    return []
  }
}

export function readMonitors(targetDb: DatabaseSync = defaultDb): unknown[] {
  try {
    return targetDb
      .prepare('SELECT id, name, active, type, url, hostname, port, interval, description FROM monitors ORDER BY id')
      .all()
  } catch {
    return []
  }
}

export type CollectOptions = {
  db: DatabaseSync
  date: Date
  instanceId: string
  includeKuma?: boolean
}

export async function collectStreamEntries(opts: CollectOptions): Promise<{
  entries: StreamTarEntry[]
  manifest: Manifest
  cleanup(): void
}> {
  const { db, date, instanceId } = opts
  const entries: StreamTarEntry[] = []
  const members: Array<{ name: string; size: number; sha256: string }> = []
  const pushBuf = (name: string, data: Buffer) => {
    entries.push({ name, size: data.length, data, mtime: date })
    members.push({ name, size: data.length, sha256: sha256(data) })
  }
  const pushFile = async (name: string, filePath: string) => {
    const meta = await fileHashAndSize(filePath)
    entries.push({ name, size: meta.size, filePath, mtime: date })
    members.push({ name, size: meta.size, sha256: meta.sha256 })
  }

  const tmp = join(DATA_DIR, '.snapshot-' + process.pid + '-' + randomUUID() + '.db')
  const cleanup = () => {
    try { rmSync(tmp, { force: true }) } catch { /* ignore */ }
  }
  try {
    await snapshotDb(db, tmp)
    await pushFile('pinboard.db', tmp)

    const beats = readHeartbeats(date, db)
    if (beats.length) pushBuf('heartbeats-' + dayStamp(date) + '.csv.gz', gzipSync(Buffer.from(heartbeatCsv(beats))))

    const monitors = readMonitors(db)
    if (monitors.length) pushBuf('monitors.json', Buffer.from(JSON.stringify(monitors, null, 2)))

    for (const name of ['metrics.json', 'kuma-pass.txt', 'secret.key']) {
      const p = join(DATA_DIR, name)
      if (existsSync(p) && statSync(p).isFile()) await pushFile('data/' + name, p)
    }

    const ledger = readServicesLedger()
    if (ledger.status === 'ok') pushBuf(SERVICES_MEMBER, Buffer.from(ledger.raw, 'utf8'))

    const manifestLedger: ManifestLedger = {
      member: SERVICES_MEMBER,
      status: ledger.status,
      source: ledger.path,
      ...(ledger.status !== 'ok' ? { reason: ledger.reason } : {}),
    }

    for (const path of resolveConfigPaths(ROOT_CONFIGS, { dataDir: DATA_DIR, cwd: process.cwd() })) {
      await pushFile(basename(path), path)
    }

    const uploads = join(DATA_DIR, 'uploads')
    if (existsSync(uploads)) {
      for (const name of readdirSync(uploads).sort()) {
        const p = join(uploads, name)
        if (name.startsWith('.') || !statSync(p).isFile()) continue
        await pushFile('data/uploads/' + name, p)
      }
    }

    const s3Rows = db
      .prepare("SELECT object_key AS key, bytes, sha256 FROM attachments WHERE storage = 's3' AND object_key IS NOT NULL ORDER BY id")
      .all() as Array<{ key: string; bytes: number; sha256: string | null }>
    const cfg = storage().config
    const manifestExternal: ManifestExternal = {
      driver: cfg.driver,
      credentialSource: cfg.driver === 's3' ? 'env' : 'none',
      ...(cfg.driver === 's3' ? { bucket: cfg.bucket, prefix: cfg.prefix } : {}),
      objects: s3Rows.map((r) => ({ key: String(r.key), bytes: Number(r.bytes), sha256: r.sha256 ?? null })),
    }

    const manifest: Manifest = {
      instanceId,
      createdAt: date.toISOString(),
      members,
      ledger: manifestLedger,
      external: manifestExternal,
    }
    const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2))
    entries.unshift({ name: 'manifest.json', size: manifestBuf.length, data: manifestBuf, mtime: date })
    return { entries, manifest, cleanup }
  } catch (err) {
    cleanup()
    throw err
  }
}

export async function collectEntries(opts: CollectOptions): Promise<{ entries: TarEntry[]; manifest: Manifest }> {
  const { entries: streamed, manifest, cleanup } = await collectStreamEntries(opts)
  try {
    const entries: TarEntry[] = streamed.map((e) => ({
      name: e.name,
      data: e.data ? e.data : readFileSync(e.filePath!),
      mtime: e.mtime,
      mode: e.mode,
    }))
    return { entries, manifest }
  } finally {
    cleanup()
  }
}
