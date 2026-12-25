// 备份编排：进程内互斥、流式打包到唯一临时文件、原子发布本机文件 + 上传远端库、失败状态持久化。
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { getSetting, setSetting } from '../auth/store.js'
import { instanceId } from '../tunnel-core.js'
import { archiveHeartbeats, buildPackageFile, listLocal, pruneLocal, publishLocal, type BuiltPackageFile, KEEP } from './local.js'
import { loadRemoteConfig, pruneRows, REMOTE_MAX_BYTES, upload, type RemoteConfig } from './remote.js'
import { t } from '../i18n.js'

export type DestState = { ok: boolean; at: string; detail?: string; error?: string; count?: number }

const LOCAL_STATE = 'backup.local.state'
const REMOTE_STATE = 'backup.remote.state'

let backupRunning = false

/** 是否当前有备份任务在跑（供测试/状态排查） */
export function isBackupRunning(): boolean {
  return backupRunning
}

export function localEnabled(): boolean {
  return process.env.BACKUP !== '0'
}

function readState(db: DatabaseSync, key: string): DestState | null {
  const raw = getSetting(db, key)
  if (!raw) return null
  try { return JSON.parse(raw) as DestState } catch { return null }
}

function writeState(db: DatabaseSync, key: string, s: DestState) {
  setSetting(db, key, JSON.stringify(s))
}

export type RunReport = { local?: DestState; remote?: DestState }

/** 跑一次备份。only 用来单独触发某一个目的地（页面上两个按钮）；同进程并发调用直接拒掉。 */
export async function runBackup(db: DatabaseSync, opts: { only?: 'local' | 'remote'; date?: Date } = {}): Promise<RunReport> {
  const now = opts.date ?? new Date()
  const at = now.toISOString()
  const id = instanceId(db)
  const report: RunReport = {}
  const needLocal = opts.only !== 'remote' && localEnabled()
  const remoteCfg = opts.only === 'local' ? null : loadRemoteConfig(db)

  if (backupRunning) {
    const busy: DestState = { ok: false, at, error: t('已有备份任务正在运行，请稍后重试') }
    if (needLocal) report.local = busy
    if (remoteCfg) report.remote = busy
    if (!needLocal && !remoteCfg) report.local = busy
    return report
  }

  backupRunning = true
  let pkg: BuiltPackageFile | null = null
  let publishedPath: string | null = null

  try {
    // 审计归档先写（和 14 份保留无关；一天只写一次）：
    // 先补归档上一个完整自然日（B6），避免凌晨 03:00 定时任务只存下当天前 3 小时的半天样本。
    const prevDay = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
    try { archiveHeartbeats(prevDay, { overwrite: true }) } catch (e) { console.error('[backup] 上一日心跳归档失败:', String(e)) }
    try { archiveHeartbeats(now) } catch (e) { console.error('[backup] 心跳归档失败:', String(e)) }

    if (needLocal || remoteCfg) {
      try {
        pkg = await buildPackageFile(db, now, id)
      } catch (e) {
        const err = t('打包失败：') + String((e as Error).message ?? e)
        if (needLocal) {
          const s: DestState = { ok: false, at, error: err }
          writeState(db, LOCAL_STATE, s)
          report.local = s
        }
        if (remoteCfg) {
          const s: DestState = { ok: false, at, error: err }
          writeState(db, REMOTE_STATE, s)
          report.remote = s
        }
      }
    }

    if (needLocal && pkg) {
      try {
        const { file, size } = publishLocal(pkg)
        publishedPath = file
        const removed = pruneLocal(KEEP)
        const count = listLocal().length
        const s: DestState = { ok: true, at, detail: pkg.name + ' · ' + Math.round(size / 1024) + ' KB' + (removed.length ? t(' · 清理 {n} 份', { n: removed.length }) : ''), count }
        writeState(db, LOCAL_STATE, s)
        report.local = s
      } catch (e) {
        const s: DestState = { ok: false, at, error: String((e as Error).message ?? e) }
        writeState(db, LOCAL_STATE, s)
        report.local = s
      }
    }

    if (remoteCfg && pkg) {
      try {
        if (pkg.size > REMOTE_MAX_BYTES()) {
          throw new Error(t('备份包超过远端单行上限（{mb} MB），请改用本地备份或对象存储', { mb: Math.round(REMOTE_MAX_BYTES() / (1024 * 1024)) }))
        }
        const sourcePath = publishedPath ?? pkg.tmpFile
        const data = readFileSync(sourcePath)
        await upload(remoteCfg, { id: randomUUID(), instanceId: id, filename: pkg.name, createdAt: at, sha256: pkg.sha256, data })
        const pruned = await pruneRows(remoteCfg, KEEP, id)
        const s: DestState = { ok: true, at, detail: pkg.name + ' · ' + Math.round(pkg.size / 1024) + ' KB' + (pruned ? t(' · 清理 {n} 份', { n: pruned }) : '') }
        writeState(db, REMOTE_STATE, s)
        report.remote = s
      } catch (e) {
        const s: DestState = { ok: false, at, error: String((e as Error).message ?? e) }
        writeState(db, REMOTE_STATE, s)
        report.remote = s
      }
    }

    return report
  } finally {
    if (pkg && !publishedPath) pkg.cleanup()
    backupRunning = false
  }
}

export type Status = {
  local: { enabled: boolean; count: number; state: DestState | null }
  remote: { enabled: boolean; state: DestState | null; config: (Omit<RemoteConfig, 'password'> & { hasPassword: boolean }) | null }
}

export function backupStatus(db: DatabaseSync): Status {
  const cfg = loadRemoteConfig(db)
  const { password, ...rest } = cfg ?? ({} as RemoteConfig)
  return {
    local: { enabled: localEnabled(), count: listLocal().length, state: readState(db, LOCAL_STATE) },
    remote: {
      enabled: !!cfg,
      state: readState(db, REMOTE_STATE),
      config: cfg ? { ...rest, hasPassword: !!password } : null,
    },
  }
}
