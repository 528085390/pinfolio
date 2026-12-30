import { randomUUID } from 'node:crypto'
import { backupOverview } from './backup-status.js'
import { t } from '../../../i18n.js'
import { REMOTE_MAX_BYTES, localEnabled, normalizeConfig, type RemoteConfig } from '../domain/core.js'
import type {
  BackupLocalStoragePort,
  BackupRemoteStoragePort,
  BackupStateRepository,
  BackupStatus,
  BuiltPackageFile,
  DestState,
  RunReport,
} from '../domain/repositories.js'

const LOCAL_STATE = 'backup.local.state'
const LAST_SUCCESS = 'backup.local.lastSuccess'
const LAST_FAILURE = 'backup.local.lastFailure'
const REMOTE_STATE = 'backup.remote.state'

let backupRunning = false

export function isBackupRunning(): boolean {
  return backupRunning
}

export interface BackupUseCasesDeps {
  state: BackupStateRepository
  local: BackupLocalStoragePort
  remote: BackupRemoteStoragePort
  redactError?: (msg: string) => string
  onRun?: (run: {
    runKey: string
    trigger: 'scheduled' | 'manual' | 'cli'
    status: 'succeeded' | 'failed'
    startedAt: string
    finishedAt: string
    errorSummary?: string
    archiveName?: string
  }) => Promise<unknown> | unknown
}

function defaultRedactError(raw: string): string {
  return String(raw ?? '')
    .replace(/\0/g, '')
    .replace(/pfa_[\w-]{43}/g, '[redacted]')
    .replace(/pb_[\w-]{20,}/g, '[redacted]')
    .replace(/enc:v1:[^\s]+/g, '[redacted]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/(?:postgres(?:ql)?|mysql|https?):\/\/[^\s]+/gi, '[url]')
    .replace(/(?:token|secret|password|apikey|api_key)\s*[:=]\s*\S+/gi, '[redacted]')
    .slice(0, 240)
}

export class BackupUseCases {
  constructor(private readonly deps: BackupUseCasesDeps) {}

  isRunning(): boolean {
    return backupRunning
  }

  getStatus(): BackupStatus {
    const cfg = this.deps.remote.loadConfig()
    const { password, ...rest } = cfg ?? ({} as RemoteConfig)
    const state = this.deps.state.readState(LOCAL_STATE)
    return {
      ...backupOverview('sqlite', {
        state,
        lastSuccess: state?.ok ? state : this.deps.state.readState(LAST_SUCCESS),
        lastFailure: state?.ok === false ? state : this.deps.state.readState(LAST_FAILURE),
      }, () => this.listLocal(), this.deps.local.keepCount()),
      remote: {
        enabled: !!cfg,
        state: this.deps.state.readState(REMOTE_STATE),
        config: cfg ? { ...rest, hasPassword: !!password } : null,
      },
    }
  }

  // SQLite 的一次运行可能只上传远端，不能用整次运行结果覆盖本地状态。
  // 切换结果时保留上一次异类记录，兼容升级前仅有 local.state 的实例。
  private saveLocalState(state: DestState) {
    const previous = this.deps.state.readState(LOCAL_STATE)
    if (previous && previous.ok !== state.ok) {
      this.deps.state.writeState(previous.ok ? LAST_SUCCESS : LAST_FAILURE, previous)
    }
    this.deps.state.writeState(LOCAL_STATE, state)
  }

  listLocal() {
    return this.deps.local.listLocal()
  }

  async readManifest(name: string) {
    return this.deps.local.readManifestAsync(name)
  }

  getLocalFilePath(name: string): string | null {
    const p = this.deps.local.backupPath(name)
    if (!p || !this.deps.local.exists(p)) return null
    return p
  }

  deleteLocal(name: string): boolean {
    return this.deps.local.deleteLocal(name)
  }

  async runBackup(opts: { only?: 'local' | 'remote'; date?: Date; trigger?: 'scheduled' | 'manual' | 'cli'; runKey?: string } = {}): Promise<RunReport> {
    const now = opts.date ?? new Date()
    const at = now.toISOString()
    const trigger = opts.trigger ?? 'manual'
    const runKey = opts.runKey ?? `backup-${at.replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`
    const id = this.deps.state.getInstanceId()
    const report: RunReport = {}
    const needLocal = opts.only !== 'remote' && localEnabled()
    const remoteCfg = opts.only === 'local' ? null : this.deps.remote.loadConfig()
    if (!needLocal && !remoteCfg) return report

    if (backupRunning) {
      const busy: DestState = { ok: false, at, error: t('已有备份任务正在运行，请稍后重试') }
      if (needLocal) report.local = busy
      if (remoteCfg) report.remote = busy
      return report
    }

    backupRunning = true
    let pkg: BuiltPackageFile | null = null
    let publishedPath: string | null = null

    try {
      const prevDay = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
      try { this.deps.local.archiveHeartbeats(prevDay, { overwrite: true }) } catch (e) { console.error('[backup] 上一日心跳归档失败:', String(e)) }
      try { this.deps.local.archiveHeartbeats(now) } catch (e) { console.error('[backup] 心跳归档失败:', String(e)) }

      if (needLocal || remoteCfg) {
        try {
          pkg = await this.deps.local.buildPackageFile(now, id)
        } catch (e) {
          const err = t('打包失败：') + (this.deps.redactError ?? defaultRedactError)(String((e as Error).message ?? e))
          if (needLocal) {
            const s: DestState = { ok: false, at, runKey, error: err }
            this.saveLocalState(s)
            report.local = s
          }
          if (remoteCfg) {
            const s: DestState = { ok: false, at, error: err }
            this.deps.state.writeState(REMOTE_STATE, s)
            report.remote = s
          }
        }
      }

      if (needLocal && pkg) {
        try {
          const { file, size } = this.deps.local.publishLocal(pkg)
          publishedPath = file
          // 包已发布。清理和统计各自尽力完成，不改变发布结果。
          let removed = 0
          try {
            removed = this.deps.local.pruneLocal(this.deps.local.keepCount(), pkg.name).length
          } catch {
            console.warn('[backup] Could not prune local archives')
          }
          const s: DestState = {
            ok: true,
            at,
            runKey,
            archiveName: pkg.name,
            detail: pkg.name + ' · ' + Math.round(size / 1024) + ' KB' + (removed ? t(' · 清理 {n} 份', { n: removed }) : ''),
          }
          try {
            s.count = this.deps.local.listLocal().length
          } catch {
            console.warn('[backup] Could not count local archives')
          }
          this.saveLocalState(s)
          report.local = s
        } catch (e) {
          const s: DestState = { ok: false, at, runKey, error: (this.deps.redactError ?? defaultRedactError)(String((e as Error).message ?? e)) }
          this.saveLocalState(s)
          report.local = s
        }
      }

      if (remoteCfg && pkg) {
        try {
          if (pkg.size > REMOTE_MAX_BYTES()) {
            throw new Error(t('备份包超过远端单行上限（{mb} MB），请改用本地备份或对象存储', { mb: Math.round(REMOTE_MAX_BYTES() / (1024 * 1024)) }))
          }
          const sourcePath = publishedPath ?? pkg.tmpFile
          const data = this.deps.local.readFileBytes(sourcePath)
          await this.deps.remote.upload(remoteCfg, { id: randomUUID(), instanceId: id, filename: pkg.name, createdAt: at, sha256: pkg.sha256, data })
          const pruned = await this.deps.remote.pruneRows(remoteCfg, this.deps.local.keepCount(), id)
          const s: DestState = {
            ok: true,
            at,
            detail: pkg.name + ' · ' + Math.round(pkg.size / 1024) + ' KB' + (pruned ? t(' · 清理 {n} 份', { n: pruned }) : ''),
          }
          this.deps.state.writeState(REMOTE_STATE, s)
          report.remote = s
        } catch (e) {
          const s: DestState = { ok: false, at, error: String((e as Error).message ?? e) }
          this.deps.state.writeState(REMOTE_STATE, s)
          report.remote = s
        }
      }

      if (this.deps.onRun) {
        const failedErr = (report.local && !report.local.ok ? report.local.error : '') || (report.remote && !report.remote.ok ? report.remote.error : '')
        const redact = this.deps.redactError ?? defaultRedactError
        try {
          await this.deps.onRun({
            runKey,
            trigger,
            status: failedErr ? 'failed' : 'succeeded',
            startedAt: at,
            finishedAt: new Date().toISOString(),
            errorSummary: failedErr ? redact(failedErr) : undefined,
            archiveName: pkg?.name,
          })
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          console.warn('[backup] failed to record backup_runs: ' + redact(msg))
        }
      }

      return report
    } finally {
      if (pkg && !publishedPath) pkg.cleanup()
      backupRunning = false
    }
  }

  async listRemote() {
    const cfg = this.deps.remote.loadConfig()
    if (!cfg) return { enabled: false, rows: [] }
    try {
      const rows = await this.deps.remote.listRows(cfg)
      return { enabled: true, rows }
    } catch (e) {
      return { enabled: true, rows: [], error: String((e as Error).message ?? e) }
    }
  }

  async testRemote(body: any) {
    const saved = this.deps.remote.loadConfig()
    try {
      const cfg = normalizeConfig({ ...(saved ?? {}), ...body, password: body?.password || saved?.password || '' })
      const r = await this.deps.remote.testConnection(cfg)
      return { ok: true as const, version: r.version }
    } catch (e) {
      return { ok: false as const, error: String((e as Error).message ?? e) }
    }
  }

  saveRemoteConfig(body: any) {
    try {
      const cfg = this.deps.remote.saveConfig(body)
      const { password, ...rest } = cfg
      return { ok: true as const, config: { ...rest, hasPassword: true } }
    } catch (e) {
      return { ok: false as const, error: String((e as Error).message ?? e) }
    }
  }

  clearRemoteConfig() {
    this.deps.remote.clearConfig()
    return { ok: true }
  }

  async deleteRemote(id: string) {
    const cfg = this.deps.remote.loadConfig()
    if (!cfg) return { ok: false as const, status: 400 as const, error: t('还没配置远端库') }
    try {
      await this.deps.remote.deleteRow(cfg, id)
      return { ok: true as const }
    } catch (e) {
      return { ok: false as const, status: 500 as const, error: String((e as Error).message ?? e) }
    }
  }

  async downloadRemoteToLocal(id: string) {
    const cfg = this.deps.remote.loadConfig()
    if (!cfg) return { ok: false as const, status: 400 as const, error: t('还没配置远端库') }
    try {
      const row = await this.deps.remote.fetchRow(cfg, id)
      if (!row) return { ok: false as const, status: 404 as const, error: t('远端找不到这份备份') }
      const target = this.deps.local.backupPath(row.filename)
      if (!target) return { ok: false as const, status: 400 as const, error: t('远端备份文件名不合法') }
      this.deps.local.writeDownloadedBackup(target, row.data)
      return { ok: true as const, target, size: row.data.length }
    } catch (e) {
      return { ok: false as const, status: 500 as const, error: String((e as Error).message ?? e) }
    }
  }
}
