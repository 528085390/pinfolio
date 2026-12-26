import { t } from '../../../i18n.js'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { SERVICES_MEMBER, parseManifest, safeMember, type Manifest, type ManifestExternal } from '../domain/core.js'
import { readTar } from './tar.js'

export type RestoreOptions = {
  file: string
  targetDir: string
  servicesFile?: string
  currentDataDir?: string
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

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex')

function insideDir(base: string, candidate: string): boolean {
  const b = norm(base)
  const c = norm(candidate)
  return c !== b && c.startsWith(b + sep)
}

function norm(p: string): string {
  const abs = resolve(p)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

export function restorePackage(opts: RestoreOptions): RestoreReport {
  const target = resolve(opts.targetDir)
  if (opts.currentDataDir && norm(target) === norm(opts.currentDataDir)) {
    throw new Error(t('拒绝恢复到当前实例的数据目录 {target}；请指定一个独立的空目录', { target }))
  }

  const report: RestoreReport = {
    createdAt: null,
    instanceId: null,
    restored: [],
    ledger: { status: 'missing_in_package', path: join(target, SERVICES_MEMBER) },
    external: null,
    warnings: [],
    errors: [],
  }

  let entries
  try {
    entries = readTar(gunzipSync(readFileSync(opts.file)))
  } catch (e: any) {
    report.errors.push(t('读取备份包失败：{reason}', { reason: String(e?.message || e) }))
    return report
  }

  const manifestEntry = entries.find((e) => e.name === 'manifest.json')
  let manifest: Manifest | null = null
  if (!manifestEntry) {
    report.errors.push(t('备份包缺少 manifest.json，无法校验成员完整性，已中止解包'))
    return report
  }
  try {
    manifest = parseManifest(manifestEntry.data.toString('utf8'))
    report.createdAt = manifest.createdAt ?? null
    report.instanceId = manifest.instanceId ?? null
  } catch (e: any) {
    report.errors.push(t('manifest.json 解析失败：{reason}，已中止解包', { reason: String(e?.message || e) }))
    return report
  }
  const expected = new Map(manifest.members.map((m) => [String(m.name), m]))

  for (const entry of entries) {
    if (entry.name === 'manifest.json') continue
    if (!safeMember(entry.name)) {
      report.errors.push(t('拒绝解包非法路径：{name}', { name: entry.name }))
      continue
    }
    const dest = resolve(target, entry.name)
    if (!insideDir(target, dest)) {
      report.errors.push(t('拒绝解包越界路径：{name}', { name: entry.name }))
      continue
    }
    const meta = expected.get(entry.name)
    if (!meta) {
      report.errors.push(t('拒绝解包未列入清单的成员：{name}', { name: entry.name }))
      continue
    }
    if (meta.size !== entry.data.length || meta.sha256 !== sha256(entry.data)) {
      report.errors.push(t('成员校验失败（大小或 sha256 与清单不符）：{name}', { name: entry.name }))
      continue
    }
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, entry.data)
    report.restored.push(entry.name)
  }

  for (const suffix of ['-wal', '-shm']) {
    const p = join(target, 'pinboard.db' + suffix)
    if (existsSync(p)) {
      try { rmSync(p, { force: true }) } catch (e: any) {
        report.warnings.push(t('没能清掉旧 WAL 残留 {path}：{reason}', { path: p, reason: String(e?.message || e) }))
      }
    }
  }

  if (report.restored.includes(SERVICES_MEMBER)) {
    report.ledger = { status: 'restored', path: join(target, SERVICES_MEMBER) }
    if (opts.servicesFile && norm(opts.servicesFile) !== norm(report.ledger.path)) {
      try {
        mkdirSync(dirname(opts.servicesFile), { recursive: true })
        copyFileSync(report.ledger.path, opts.servicesFile)
        report.ledger.path = opts.servicesFile
      } catch (e: any) {
        report.errors.push(t('复制服务台账到自定义 SERVICES_FILE 失败：{reason}', { reason: String(e?.message || e) }))
      }
    }
  } else if (manifest?.ledger?.status === 'corrupted') {
    report.ledger = { status: 'corrupted_in_package', path: join(target, SERVICES_MEMBER) }
    report.warnings.push(
      t('备份时服务部署台账已损坏（{reason}），包内没有有效台账；服务部署关系未恢复，请从 data/services-backups/ 找回历史文件。', { reason: manifest.ledger.reason || t('解析失败') }),
    )
  } else {
    report.warnings.push(
      t('旧备份包缺少服务部署台账 {member}：服务/主机/部署/观测绑定未恢复；请单独找回 data/services.json 或 data/services-backups/ 中的历史文件。', { member: SERVICES_MEMBER }),
    )
  }
  if (manifest?.ledger?.status === 'missing' && report.ledger.status === 'restored') {
    report.warnings.push(t('备份清单标记台账缺失，但包内实际包含 {member}，已按包内文件恢复。', { member: SERVICES_MEMBER }))
  }

  report.external = manifest?.external ?? null
  const externalObjects = report.external?.objects ?? []
  if (externalObjects.length) {
    const bucket = report.external?.bucket ? t('（桶 {bucket}，前缀 {prefix}）', { bucket: report.external.bucket, prefix: report.external?.prefix || '' }) : ''
    report.warnings.push(
      t('{n} 个对象存储附件未随包恢复{bucket}：请先独立复制对象桶/同步清单中的对象键，再为恢复后的实例配置同一组 S3_* 环境变量并启动服务。', { n: externalObjects.length, bucket }),
    )
  }

  return report
}
