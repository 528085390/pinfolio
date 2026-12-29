import { t } from '../../../i18n.js'
import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DATA_DIR } from '../../../db.js'
import { parseServices, type ServicesData, type ServicesLedger, type ServicesPayload } from '../domain/model.js'
import type { ServicesLedgerRepository } from '../domain/repositories.js'

export type { ServicesLedger, ServicesPayload }

// 服务栏的数据文件（data/services.json，每次请求热读）。
// 与观测无关：这里只登记「谁部署在谁上面」，不产生检查、没有心跳、不进观测统计。
export const SERVICES_FILE = process.env.SERVICES_FILE || join(DATA_DIR, 'services.json')

const BACKUP_KEEP = 10
const BACKUP_RE = /^services-\d{8}-\d{6}(-\d+)?\.json$/

function stamp(d = new Date()): string {
  const p = (n: number, w = 2) => String(n).padStart(w, '0')
  return (
    d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' +
    p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds())
  )
}

/** JSON 文件台账仓储适配器（保留写前自动备份 10 份与原子 tmp + rename；同步 *Sync 供兼容函数复用） */
export class JsonServicesRepository implements ServicesLedgerRepository {
  private readonly file: string
  private readonly backupDir: string

  constructor(file: string = SERVICES_FILE, private afterSave?: () => Promise<void>) {
    this.file = file
    this.backupDir = join(dirname(file), 'services-backups')
  }

  readLedgerSync(file: string = this.file): ServicesLedger {
    let raw: string
    try {
      raw = readFileSync(file, 'utf8')
    } catch (e: any) {
      if (e?.code === 'ENOENT') return { status: 'missing', path: file, reason: t('台账文件不存在') }
      return { status: 'corrupted', path: file, reason: String(e?.message || e) }
    }
    if (!raw.trim()) return { status: 'missing', path: file, reason: t('台账文件为空') }
    try {
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(t('顶层不是 JSON 对象'))
      return { status: 'ok', path: file, raw, data: parseServices(parsed) }
    } catch (e: any) {
      return { status: 'corrupted', path: file, reason: String(e?.message || e) }
    }
  }

  loadSync(): ServicesPayload {
    const ledger = this.readLedgerSync(this.file)
    if (ledger.status === 'ok') return { ...ledger.data, file: this.file }
    return { servers: [], services: [], deploys: [], monitors: {}, file: this.file }
  }

  saveSync(data: ServicesData): ServicesPayload {
    mkdirSync(dirname(this.file), { recursive: true })
    try {
      const raw = readFileSync(this.file, 'utf8')
      if (raw.trim()) {
        mkdirSync(this.backupDir, { recursive: true })
        writeFileSync(this.nextBackupPath(), raw, 'utf8')
        this.pruneBackups()
      }
    } catch {
      /* 第一次写：还没有旧文件，不用备份 */
    }
    const next: ServicesData = {
      servers: data.servers,
      services: data.services,
      deploys: data.deploys,
      monitors: data.monitors,
    }
    const tmp = this.file + '.tmp'
    writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8')
    renameSync(tmp, this.file)
    return this.loadSync()
  }

  listBackupsSync(): string[] {
    try {
      return readdirSync(this.backupDir).filter((n) => BACKUP_RE.test(n)).sort().reverse()
    } catch {
      return []
    }
  }

  async readLedger(file: string = this.file): Promise<ServicesLedger> { return this.readLedgerSync(file) }
  async load(): Promise<ServicesPayload> { return this.loadSync() }
  async save(data: ServicesData): Promise<ServicesPayload> {
    const saved = this.saveSync(data)
    await this.afterSave?.()
    return saved
  }
  async listBackups(): Promise<string[]> { return this.listBackupsSync() }

  async exportLedgerJson(): Promise<string> {
    const data = this.loadSync()
    return JSON.stringify(
      {
        servers: data.servers,
        services: data.services,
        deploys: data.deploys,
        monitors: data.monitors,
      },
      null,
      2,
    ) + '\n'
  }

  private nextBackupPath(): string {
    const base = join(this.backupDir, 'services-' + stamp())
    for (let i = 1; i < 100; i++) {
      const file = i === 1 ? base + '.json' : base + '-' + i + '.json'
      try {
        readFileSync(file)
      } catch {
        return file
      }
    }
    return base + '-' + Date.now() + '.json'
  }

  private pruneBackups(): void {
    let names: string[]
    try {
      names = readdirSync(this.backupDir).filter((n) => BACKUP_RE.test(n)).sort()
    } catch {
      return
    }
    for (const n of names.slice(0, Math.max(0, names.length - BACKUP_KEEP))) {
      try {
        unlinkSync(join(this.backupDir, n))
      } catch {
        /* 删不掉就算了，下次再试 */
      }
    }
  }
}

const defaultRepo = new JsonServicesRepository(SERVICES_FILE)

export function readServicesLedger(file: string = SERVICES_FILE): ServicesLedger {
  return defaultRepo.readLedgerSync(file)
}

export function loadServices(): ServicesPayload {
  return defaultRepo.loadSync()
}

export function saveServices(data: ServicesData): ServicesPayload {
  return defaultRepo.saveSync(data)
}

export function listBackups(): string[] {
  return defaultRepo.listBackupsSync()
}
