// 收集要打进备份包的内容：pinboard 库快照、当天心跳 CSV、观测项定义、
// data/*.json|txt（含 secret.key）、服务部署台账、根目录 4 个配置文件。
// 清单同时标记台账状态与外部对象存储依赖（只列对象键/大小/摘要与密钥来源类型，不含密钥值）。
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { backup as sqliteBackup, DatabaseSync } from 'node:sqlite'
import { gzipSync } from 'node:zlib'
import { DATA_DIR, db as defaultDb } from '../db.js'
import { resolveConfigPaths } from './config-paths.js'
import { dayStamp, heartbeatCsv, type HeartbeatRow, type Manifest, type ManifestExternal, type ManifestLedger, SERVICES_MEMBER } from './core.js'
import { readServicesLedger } from '../services/store.js'
import { storage } from '../storage/index.js'
import type { StreamTarEntry, TarEntry } from './tar.js'

// 纯函数挪到 config-paths.ts 是为了能单测（本文件一 import 就打开 SQLite、跑迁移）；
// 这里再导出一次，任务接口约定的入口就是 resolveConfigPaths。
export { resolveConfigPaths }
export { SERVICES_MEMBER }
export type { Manifest, ManifestLedger, ManifestExternal }

/** 根目录那几个可进版本库的配置文件：存在才打 */
export const ROOT_CONFIGS = ['monitor-links.json', 'monitor-actions.json', 'host-services.json', 'quick-links.json']

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex')

/** 流式计算文件 sha256 与字节大小（避免把大文件整份读进内存） */
export async function fileHashAndSize(filePath: string): Promise<{ size: number; sha256: string }> {
  const hash = createHash('sha256')
  let size = 0
  const rs = createReadStream(filePath)
  for await (const chunk of rs) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    hash.update(buf)
    size += buf.length
  }
  return { size, sha256: hash.digest('hex') }
}

/** 用 node:sqlite 的模块级 backup() 做一致性快照 */
export async function snapshotDb(db: DatabaseSync, target: string): Promise<void> {
  await sqliteBackup(db, target)
}

/** 当天 00:00 ~ 次日 00:00（本地时区）的心跳 */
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

/** 观测项定义快照：对着心跳 CSV 看「这一条是谁」 */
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

/**
 * 流式收集备份成员（B5）：使用唯一临时快照文件名，pinboard.db 与 data/uploads/* 只保存文件路径与元数据，
 * 打包完成后由调用方执行 cleanup() 删除临时快照文件。
 */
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

  // 1) pinboard 库快照（唯一临时文件，防止手动/定时并发踩同一个 .snapshot-<pid>.db）
  const tmp = join(DATA_DIR, '.snapshot-' + process.pid + '-' + randomUUID() + '.db')
  const cleanup = () => {
    try { rmSync(tmp, { force: true }) } catch { /* ignore */ }
  }
  try {
    await snapshotDb(db, tmp)
    await pushFile('pinboard.db', tmp)

    // 2) 当天心跳 → CSV.gz（审计用）
    const beats = readHeartbeats(date, db)
    if (beats.length) pushBuf('heartbeats-' + dayStamp(date) + '.csv.gz', gzipSync(Buffer.from(heartbeatCsv(beats))))

    // 3) 观测项定义
    const monitors = readMonitors(db)
    if (monitors.length) pushBuf('monitors.json', Buffer.from(JSON.stringify(monitors, null, 2)))

    // 4) data 下的 json / txt（secret.key 必须带上，否则密文解不开）
    for (const name of ['metrics.json', 'kuma-pass.txt', 'secret.key']) {
      const p = join(DATA_DIR, name)
      if (existsSync(p) && statSync(p).isFile()) await pushFile('data/' + name, p)
    }

    // 5) 服务部署台账：从实际 SERVICES_FILE 读有效台账，以固定相对路径入包
    //    （自定义 SERVICES_FILE 也能在空目录恢复后被找到，见 server/backup/restore.ts）
    const ledger = readServicesLedger()
    if (ledger.status === 'ok') pushBuf(SERVICES_MEMBER, Buffer.from(ledger.raw, 'utf8'))

    const manifestLedger: ManifestLedger = {
      member: SERVICES_MEMBER,
      status: ledger.status,
      source: ledger.path,
      ...(ledger.status !== 'ok' ? { reason: ledger.reason } : {}),
    }

    // 6) 根目录配置文件（桌面端 cwd 不可信：数据目录优先、cwd 兜底；条目名保持裸文件名）
    for (const path of resolveConfigPaths(ROOT_CONFIGS, { dataDir: DATA_DIR, cwd: process.cwd() })) {
      await pushFile(basename(path), path)
    }

    // 7) 本地附件（data/uploads）：只传文件路径流式入包，不再把 1 GB 附件整份读进内存。
    //    走对象存储的附件（attachments.storage='s3'）不在这台机器上，也不进 tar——
    //    换机器/灾备时桶要单独搬（见 docs/runbook.md「附件与对象存储」）。
    const uploads = join(DATA_DIR, 'uploads')
    if (existsSync(uploads)) {
      for (const name of readdirSync(uploads).sort()) {
        const p = join(uploads, name)
        if (name.startsWith('.') || !statSync(p).isFile()) continue
        await pushFile('data/uploads/' + name, p)
      }
    }

    // 8) 外部对象依赖：只列对象键、大小、已有摘要与密钥来源类型，避免展示密钥值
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

/** 打好包的成员列表（内存版，保留给已有单测与轻量调用方；顺序固定，manifest 在最前） */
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
