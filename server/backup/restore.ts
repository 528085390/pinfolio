// 标准备份包解包恢复：把库快照、心跳、配置、本地附件与服务部署台账还原到目标目录。
// 纯文件操作（不 import db.js，避免打开当前实例的个人库），供 CLI 与测试直接调用。
//
// 恢复范围与顺序：
//   1. 解包到目标目录，逐成员校验 manifest.json 里的 sha256，并挡住路径穿越；
//   2. 清掉目标目录里残留的 pinboard.db-wal / -shm（旧 WAL 会重放损坏新库，见 docs/backup-restore.zh.md）；
//   3. 服务部署台账固定落在 data/services.json；若目标实例用自定义 SERVICES_FILE，再复制一份到该路径；
//   4. 对象存储附件按设计不在包里 —— 清单与报告列出外部对象键/大小/摘要，提示先复制桶、再配 S3_* 启动。
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { SERVICES_MEMBER, type Manifest, type ManifestExternal } from './core.js'
import { readTar } from './tar.js'

export type RestoreOptions = {
  /** 备份包（.tar.gz）路径 */
  file: string
  /** 恢复目标目录（建议空目录） */
  targetDir: string
  /** 目标实例若用自定义 SERVICES_FILE，指定后会把台账同时写到该路径 */
  servicesFile?: string
  /** 当前实例的数据目录：拒绝把备份恢复到正在运行的个人库上 */
  currentDataDir?: string
}

export type RestoreReport = {
  createdAt: string | null
  instanceId: string | null
  /** 成功落盘的成员名 */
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

/** 只接受相对路径，禁止 .. / . / 空段 / 空字节 / 反斜杠 / 盘符 / 绝对路径 */
function safeMember(name: string): boolean {
  if (!name || name.includes('\0') || name.startsWith('/') || name.includes('\\') || /^[A-Za-z]:/.test(name)) return false
  return !name.split('/').some((seg) => seg === '..' || seg === '.' || seg === '')
}

/** 目标路径必须严格位于 base 目录内（挡住任何编码/解析后的越界） */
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
    throw new Error('拒绝恢复到当前实例的数据目录 ' + target + '；请指定一个独立的空目录')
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
    report.errors.push('读取备份包失败：' + String(e?.message || e))
    return report
  }

  const manifestEntry = entries.find((e) => e.name === 'manifest.json')
  let manifest: Manifest | null = null
  if (!manifestEntry) {
    report.errors.push('备份包缺少 manifest.json，无法校验成员完整性，已中止解包')
    return report
  }
  try {
    const parsed = JSON.parse(manifestEntry.data.toString('utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.members)) {
      throw new Error('members 字段缺失或不是数组')
    }
    manifest = parsed as Manifest
    report.createdAt = manifest.createdAt ?? null
    report.instanceId = manifest.instanceId ?? null
  } catch (e: any) {
    report.errors.push('manifest.json 解析失败：' + String(e?.message || e) + '，已中止解包')
    return report
  }
  const expected = new Map(manifest.members.map((m) => [String(m.name), m]))

  for (const entry of entries) {
    if (entry.name === 'manifest.json') continue
    if (!safeMember(entry.name)) {
      report.errors.push('拒绝解包非法路径：' + entry.name)
      continue
    }
    const dest = resolve(target, entry.name)
    if (!insideDir(target, dest)) {
      report.errors.push('拒绝解包越界路径：' + entry.name)
      continue
    }
    const meta = expected.get(entry.name)
    if (!meta) {
      report.errors.push('拒绝解包未列入清单的成员：' + entry.name)
      continue
    }
    if (meta.size !== entry.data.length || meta.sha256 !== sha256(entry.data)) {
      report.errors.push('成员校验失败（大小或 sha256 与清单不符）：' + entry.name)
      continue
    }
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, entry.data)
    report.restored.push(entry.name)
  }

  // 解包后清掉旧 WAL 残留，避免 SQLite 重放把刚恢复的库打坏
  for (const suffix of ['-wal', '-shm']) {
    const p = join(target, 'pinboard.db' + suffix)
    if (existsSync(p)) {
      try { rmSync(p, { force: true }) } catch (e: any) {
        report.warnings.push('没能清掉旧 WAL 残留 ' + p + '：' + String(e?.message || e))
      }
    }
  }

  // 服务部署台账：固定相对路径入包；旧包缺台账要明确提示
  if (report.restored.includes(SERVICES_MEMBER)) {
    report.ledger = { status: 'restored', path: join(target, SERVICES_MEMBER) }
    if (opts.servicesFile && norm(opts.servicesFile) !== norm(report.ledger.path)) {
      try {
        mkdirSync(dirname(opts.servicesFile), { recursive: true })
        copyFileSync(report.ledger.path, opts.servicesFile)
        report.ledger.path = opts.servicesFile
      } catch (e: any) {
        report.errors.push('复制服务台账到自定义 SERVICES_FILE 失败：' + String(e?.message || e))
      }
    }
  } else if (manifest?.ledger?.status === 'corrupted') {
    report.ledger = { status: 'corrupted_in_package', path: join(target, SERVICES_MEMBER) }
    report.warnings.push(
      '备份时服务部署台账已损坏（' + (manifest.ledger.reason || '解析失败') + '），包内没有有效台账；' +
      '服务部署关系未恢复，请从 data/services-backups/ 找回历史文件。',
    )
  } else {
    report.warnings.push(
      '旧备份包缺少服务部署台账 ' + SERVICES_MEMBER + '：服务/主机/部署/观测绑定未恢复；' +
      '请单独找回 data/services.json 或 data/services-backups/ 中的历史文件。',
    )
  }
  if (manifest?.ledger?.status === 'missing' && report.ledger.status === 'restored') {
    report.warnings.push('备份清单标记台账缺失，但包内实际包含 ' + SERVICES_MEMBER + '，已按包内文件恢复。')
  }

  // 外部对象存储依赖：清单只列对象键/大小/摘要与密钥来源类型，不含密钥值
  report.external = manifest?.external ?? null
  const externalObjects = report.external?.objects ?? []
  if (externalObjects.length) {
    const bucket = report.external?.bucket ? '（桶 ' + report.external.bucket + '，前缀 ' + (report.external?.prefix || '') + '）' : ''
    report.warnings.push(
      externalObjects.length + ' 个对象存储附件未随包恢复' + bucket + '：' +
      '请先独立复制对象桶/同步清单中的对象键，再为恢复后的实例配置同一组 S3_* 环境变量并启动服务。',
    )
  }

  return report
}
