import { t } from '../../../i18n.js'
import { createHash } from 'node:crypto'
import {
  constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { resolveDataDir } from '../../../shared/infrastructure/paths.js'
import { SERVICES_MEMBER, parseManifest, safeMember, type Manifest, type ManifestExternal } from '../domain/core.js'
import { ROOT_CONFIGS } from './files-meta.js'
import { readTar } from './tar.js'
import { verifyLedger, verifySqliteRestore } from './verify-sqlite-restore.js'

export type RestoreOptions = {
  file: string
  targetDir: string
  servicesFile?: string
  currentDataDir?: string
  mode?: 'stage' | 'data'
}

export type RestoreReport = {
  createdAt: string | null
  instanceId: string | null
  restored: string[]
  ledger: {
    status: 'restored' | 'missing_in_package' | 'corrupted_in_package'
    path: string
  }
  external: ManifestExternal | null
  warnings: string[]
  errors: string[]
}

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })

// 也解析尚未创建的路径的父目录，防止通过目录联接绕过当前数据根检查。
function canonical(path: string): string {
  let parent = resolve(path)
  const tail: string[] = []
  while (!stat(parent)) {
    if (dirname(parent) === parent) throw new Error('找不到目标所在卷')
    tail.unshift(basename(parent))
    parent = dirname(parent)
  }
  const full = join(realpathSync.native(parent), ...tail)
  return process.platform === 'win32' ? full.toLowerCase() : full
}

function within(path: string, root: string) {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)
}

function emptyTarget(target: string) {
  const info = stat(target)
  if (info && (!info.isDirectory() || info.isSymbolicLink() || readdirSync(target).length)) {
    throw new Error('目标必须是独立空目录，拒绝链接或覆盖已有文件（含 WAL/SHM）：' + target)
  }
  return !!info
}

function destination(name: string, runnable: boolean) {
  if (!safeMember(name) || name.split('/').some(part =>
    /[<>:"|?*\x00-\x1f]|[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part))) {
    throw new Error(t('拒绝解包非法路径：{name}', { name }))
  }
  if (!runnable) return name
  if (name === 'pinboard.db') return name
  const path = name.replace(/^data\//, '')
  if (['services.json', 'secret.key', 'metrics.json', 'kuma-pass.txt', 'monitors.json', ...ROOT_CONFIGS].includes(path)
    || /^uploads\/[^/]+$/.test(path) || /^heartbeats-\d{8}\.csv\.gz$/.test(path)) return path
  throw new Error('无法映射到 SQLite 数据目录，请先暂存检查：' + name)
}

function verifiedFiles(file: string, runnable: boolean) {
  const entries = readTar(gunzipSync(readFileSync(file)), true)
  const manifests = entries.filter(e => e.name === 'manifest.json')
  if (manifests.length !== 1) throw new Error('备份包缺少或重复 manifest.json，已中止解包')
  const manifest = parseManifest(manifests[0].data.toString('utf8'))
  const expected = new Map<string, Manifest['members'][number]>()
  for (const meta of manifest.members) {
    if (!meta || typeof meta.name !== 'string' || meta.name === 'manifest.json' || expected.has(meta.name)) {
      throw new Error('清单成员无效或重复：' + meta?.name)
    }
    expected.set(meta.name, meta)
  }

  const files = new Map<string, Manifest['members'][number] & { data: Buffer }>()
  const paths = new Set<string>()
  for (const { name, data } of entries) {
    if (name === 'manifest.json') continue
    const path = destination(name, runnable)
    const meta = expected.get(name)
    if (paths.has(path.toLowerCase())) throw new Error('归档成员重复或目标路径冲突：' + name)
    if (!meta) throw new Error(t('拒绝解包未列入清单的成员：{name}', { name }))
    paths.add(path.toLowerCase())
    if (meta.size !== data.length || meta.sha256 !== createHash('sha256').update(data).digest('hex')) {
      throw new Error(t('成员校验失败（大小或 sha256 与清单不符）：{name}', { name }))
    }
    files.set(path, { ...meta, data })
    expected.delete(name)
  }
  if (expected.size) throw new Error('缺少清单成员：' + expected.keys().next().value)
  if (!files.has('pinboard.db')) throw new Error('缺少 SQLite 快照 pinboard.db')
  if (files.has('services.json') && files.has(SERVICES_MEMBER)) throw new Error('归档含两份服务台账，路径冲突')
  return { files, manifest }
}

export function restorePackage(opts: RestoreOptions): RestoreReport {
  const target = resolve(opts.targetDir)
  const current = canonical(opts.currentDataDir ?? resolveDataDir())
  if (within(canonical(target), current)) {
    throw new Error(t('拒绝恢复到当前实例的数据目录 {target}；请指定一个独立的空目录', { target }))
  }

  const runnable = opts.mode === 'data'
  const report: RestoreReport = {
    createdAt: null, instanceId: null, restored: [],
    ledger: { status: 'missing_in_package', path: join(target, runnable ? 'services.json' : SERVICES_MEMBER) },
    external: null, warnings: [], errors: [],
  }
  let work: string | undefined
  let copied: string | undefined
  try {
    emptyTarget(target)
    const { manifest, files } = verifiedFiles(opts.file, runnable)
    report.createdAt = manifest.createdAt ?? null
    report.instanceId = manifest.instanceId ?? null
    report.external = manifest.external ?? null

    const ledgerPath = files.has('services.json') ? 'services.json' : SERVICES_MEMBER
    const ledger = files.get(ledgerPath)
    const status = manifest.ledger?.status
    if (manifest.ledger && (status === 'ok'
      ? !ledger || manifest.ledger.member !== ledger.name
      : !!ledger || (status !== 'missing' && status !== 'corrupted'))) {
      throw new Error('清单台账状态与归档成员不一致')
    }
    let custom: string | undefined
    if (ledger) {
      verifyLedger(ledger.data)
      report.ledger.path = join(target, ledgerPath)
      if (opts.servicesFile && canonical(opts.servicesFile) !== canonical(report.ledger.path)) {
        custom = resolve(opts.servicesFile)
        if (stat(custom) || within(canonical(custom), current) || within(canonical(custom), canonical(target))) {
          throw new Error('自定义 SERVICES_FILE 必须是当前数据目录和目标目录之外的新文件')
        }
      }
    } else {
      const reason = status === 'corrupted' ? '备份时服务部署台账已损坏' : '备份包缺少服务部署台账'
      const message = reason + '，服务/主机/部署未恢复，请核对原实例或 services-backups/。'
      if (status === 'corrupted') report.ledger.status = 'corrupted_in_package'
      if (opts.servicesFile || (runnable && status === 'corrupted')) throw new Error(message)
      report.warnings.push(message)
    }
    const objects = report.external?.objects
    if (objects?.length) report.warnings.push(objects.length + ' 个对象存储附件未随包恢复，请独立恢复对象并配置 S3_*。')
    if (runnable && process.env.SERVICES_FILE && !opts.servicesFile) {
      report.warnings.push('已忽略环境中的 SERVICES_FILE，启动前请取消该覆盖。')
    }
    if (runnable && ROOT_CONFIGS.some(name => files.has(name))) {
      report.warnings.push('包根配置保留在目标根，启动前请核对工作目录与各配置路径。')
    }

    // 先在同一文件系统的私有目录写完和验证。发布前再次检查，绝不清理目标中的文件。
    mkdirSync(dirname(target), { recursive: true })
    work = mkdtempSync(join(dirname(target), '.restore-'))
    for (const [path, member] of files) {
      const dest = join(work, path)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, member.data, { flag: 'wx', mode: 0o600 })
    }
    if (runnable) {
      verifySqliteRestore(work, files, report.warnings)
      // SQLite 只读连接也可能在私有目录生成临时 WAL/SHM。
      for (const suffix of ['-wal', '-shm']) rmSync(join(work, 'pinboard.db' + suffix), { force: true })
    }
    if (custom) {
      mkdirSync(dirname(custom), { recursive: true })
      copyFileSync(join(work, ledgerPath), custom, constants.COPYFILE_EXCL)
      copied = custom
    }
    const existed = emptyTarget(target)
    if (existed) rmdirSync(target)
    try {
      renameSync(work, target)
    } catch (err) {
      if (existed && !stat(target)) mkdirSync(target)
      throw err
    }
    work = undefined
    if (ledger) report.ledger = { status: 'restored', path: custom ?? report.ledger.path }
    report.restored = [...files.keys()]
  } catch (err) {
    report.errors.push(err instanceof Error ? err.message : String(err))
    if (copied) unlinkSync(copied)
  } finally {
    if (work) rmSync(work, { recursive: true, force: true })
  }
  return report
}
