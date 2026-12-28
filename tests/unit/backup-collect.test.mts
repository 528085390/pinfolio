// A2 回归：标准备份包含实际 SERVICES_FILE 的服务部署台账 + 外部对象依赖清单，
// 并可恢复到空目录（含自定义 SERVICES_FILE / 本地附件 / 旧包缺台账 / 缺对象桶 / 篡改校验）。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

const DIR = mkdtempSync(join(tmpdir(), 'pinfolio-backup-'))
const source = join(DIR, 'source')
process.env.PINBOARD_DATA = source
delete process.env.S3_DRIVER
const SERVICES_FILE = join(DIR, 'custom', 'services.json')
process.env.SERVICES_FILE = SERVICES_FILE
process.env.S3_ENDPOINT = 'https://fake-endpoint.example'
process.env.S3_BUCKET = 'external-bucket'
process.env.S3_ACCESS_KEY_ID = 'AK-FAKE-SECRET-VALUE'
process.env.S3_SECRET_ACCESS_KEY = 'SK-FAKE-SECRET-VALUE'
process.env.S3_PREFIX = 'att/'

const { db, run } = await import('../../server/db.js')
const { collectEntries } = await import('../../server/backup/collect.js')
const { createTar } = await import('../../server/backup/tar.js')
const { restorePackage } = await import('../../server/backup/restore.js')
const { parseServices } = await import('../../server/services/parse.js')
const { SERVICES_MEMBER } = await import('../../server/backup/core.js')

after(() => {
  delete process.env.SERVICES_FILE
  try { rmSync(DIR, { recursive: true, force: true }) } catch { /* ignore */ }
})

const now = new Date('2026-12-25T03:00:00.000Z')
const ledger = {
  servers: [{ id: 'os', name: 'os', vendor: 'VPS', ip: '10.0.0.1', user: 'root', monitors: [7] }],
  services: [{ id: 'pinfolio', name: 'pinfolio', kind: 'service', summary: '自用面板' }],
  deploys: [{ server: 'os', service: 'pinfolio', path: '/opt/pinfolio', runtime: 'compose', monitor: [11, 12] }],
  monitors: { '7': '主机探针', '11': 'pinfolio HTTP', '12': 'pinfolio Push' },
}
mkdirSync(join(DIR, 'custom'), { recursive: true })
writeFileSync(SERVICES_FILE, JSON.stringify(ledger, null, 2) + '\n', 'utf8')
writeFileSync(join(source, 'secret.key'), 'FAKE-MASTER-KEY')
mkdirSync(join(source, 'uploads'), { recursive: true })
writeFileSync(join(source, 'uploads', '1.png'), Buffer.from([1, 2, 3, 4]))

// 两条附件：一条本地（应进包），一条对象存储（只进清单，不进包）
const localRow = run(
  "INSERT INTO attachments (note_id, mime, ext, bytes, name, storage, object_key, sha256, created_at, orphaned_at) VALUES (NULL, 'image/png', 'png', ?, 'a.png', 'local', NULL, 'local-sha', ?, ?)",
  4, now.toISOString(), now.toISOString(),
)
run(
  "INSERT INTO attachments (note_id, mime, ext, bytes, name, storage, object_key, sha256, created_at, orphaned_at) VALUES (NULL, 'image/png', 'png', ?, 'b.png', 's3', 'att/99.png', 's3-sha', ?, ?)",
  99, now.toISOString(), now.toISOString(),
)

const { entries, manifest } = await collectEntries({ db, date: now, instanceId: 'test-instance' })
const pkgFile = join(DIR, 'pkg.tar.gz')
writeFileSync(pkgFile, gzipSync(createTar(entries)))

test('collectEntries：从自定义 SERVICES_FILE 读取有效台账，以固定相对路径入包', () => {
  assert.equal(manifest.ledger?.status, 'ok')
  assert.equal(manifest.ledger?.member, SERVICES_MEMBER)
  assert.equal(manifest.ledger?.source, SERVICES_FILE)
  const member = entries.find((e) => e.name === SERVICES_MEMBER)
  assert.ok(member)
  assert.deepEqual(parseServices(JSON.parse(member!.data.toString('utf8'))), parseServices(ledger))
  assert.equal(entries.some((e) => e.name === 'data/uploads/1.png'), true)
  assert.equal(localRow.id > 0, true)
})

test('collectEntries：清单列出外部对象键/大小/摘要与密钥来源类型，不含密钥值', () => {
  assert.equal(manifest.external?.driver, 's3')
  assert.equal(manifest.external?.credentialSource, 'env')
  assert.equal(manifest.external?.bucket, 'external-bucket')
  assert.equal(manifest.external?.prefix, 'att/')
  assert.deepEqual(manifest.external?.objects, [
    { key: 'att/99.png', bytes: 99, sha256: 's3-sha' },
  ])
  const raw = JSON.stringify(manifest)
  assert.equal(raw.includes('AK-FAKE-SECRET-VALUE'), false)
  assert.equal(raw.includes('SK-FAKE-SECRET-VALUE'), false)
  assert.equal(raw.includes('FAKE-MASTER-KEY'), false)
  assert.equal(entries.some((e) => e.name === 'data/uploads/99.png'), false)
})

test('restorePackage：空目录恢复后逐项对比服务/主机/部署/观测绑定，覆盖自定义 SERVICES_FILE', () => {
  const target = join(DIR, 'restored')
  mkdirSync(target, { recursive: true })
  const customTarget = join(DIR, 'elsewhere', 'services.json')
  const report = restorePackage({ file: pkgFile, targetDir: target, servicesFile: customTarget, currentDataDir: source })
  assert.deepEqual(report.errors, [])
  assert.equal(report.ledger.status, 'restored')
  assert.equal(report.ledger.path, customTarget)
  assert.deepEqual(JSON.parse(readFileSync(customTarget, 'utf8')), ledger)
  assert.deepEqual(parseServices(JSON.parse(readFileSync(join(target, SERVICES_MEMBER), 'utf8'))), parseServices(ledger))
  assert.deepEqual(readFileSync(join(target, 'data/uploads/1.png')), Buffer.from([1, 2, 3, 4]))
  assert.equal(readFileSync(join(target, 'data/secret.key'), 'utf8'), 'FAKE-MASTER-KEY')
  assert.equal(existsSync(join(target, 'pinboard.db-wal')), false)
  assert.ok(report.warnings.some((w) => w.includes('对象存储附件未随包恢复')))
  assert.ok(report.warnings.some((w) => w.includes('att/99.png')) === false) // 警告给数量与顺序，不直接泄漏对象键
})

test('restorePackage：旧包缺台账时明确提示未恢复服务部署关系', () => {
  const legacy = entries.filter((e) => e.name !== SERVICES_MEMBER && e.name !== 'manifest.json')
  const oldManifest = { ...manifest, ledger: undefined, members: manifest.members.filter(m => m.name !== SERVICES_MEMBER) }
  const oldFile = join(DIR, 'legacy.tar.gz')
  writeFileSync(oldFile, gzipSync(createTar([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(oldManifest)) },
    ...legacy,
  ])))
  const target = join(DIR, 'legacy-restored')
  mkdirSync(target, { recursive: true })
  const report = restorePackage({ file: oldFile, targetDir: target })
  assert.equal(report.ledger.status, 'missing_in_package')
  assert.ok(report.warnings.some((w) => w.includes('缺少服务部署台账') && w.includes('services-backups')))
  assert.equal(existsSync(join(target, SERVICES_MEMBER)), false)
})

test('restorePackage：备份时台账损坏会被标记，恢复时提示从同盘历史捞回', () => {
  const broken = entries.filter((e) => e.name !== SERVICES_MEMBER && e.name !== 'manifest.json')
  const m = { ...manifest, members: manifest.members.filter(m => m.name !== SERVICES_MEMBER),
    ledger: { member: SERVICES_MEMBER, status: 'corrupted', source: SERVICES_FILE, reason: 'Unexpected token }' } }
  const file = join(DIR, 'broken-ledger.tar.gz')
  writeFileSync(file, gzipSync(createTar([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(m)) },
    ...broken,
  ])))
  const target = join(DIR, 'broken-restored')
  mkdirSync(target, { recursive: true })
  const report = restorePackage({ file, targetDir: target })
  assert.equal(report.ledger.status, 'corrupted_in_package')
  assert.ok(report.warnings.some((w) => w.includes('已损坏') && w.includes('services-backups')))
})

test('restorePackage：成员 sha256 不符、路径穿越、恢复到当前数据目录都拒绝', () => {
  const target = join(DIR, 'guard-restored')
  mkdirSync(target, { recursive: true })
  const tampered = join(DIR, 'tampered.tar.gz')
  writeFileSync(tampered, gzipSync(createTar([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) },
    { name: 'data/secret.key', data: Buffer.from('TAMPERED') },
  ])))
  const r = restorePackage({ file: tampered, targetDir: target })
  assert.ok(r.errors.some((e) => e.includes('成员校验失败')))
  assert.equal(existsSync(join(target, 'data/secret.key')), false)

  const traversal = join(DIR, 'traversal.tar.gz')
  const traversalEntry = { name: '../escape.txt', data: Buffer.from('x') }
  writeFileSync(traversal, gzipSync(createTar([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify({ ...manifest, members: [{ name: traversalEntry.name, size: 1, sha256: createHash('sha256').update(traversalEntry.data).digest('hex') }] })) },
    traversalEntry,
  ])))
  assert.ok(restorePackage({ file: traversal, targetDir: target }).errors.some((e) => e.includes('非法路径')))
  assert.equal(existsSync(join(DIR, 'escape.txt')), false)

  assert.throws(() => restorePackage({ file: pkgFile, targetDir: DIR, currentDataDir: DIR }), /拒绝恢复到当前实例/)
})

test('restorePackage：manifest 缺失/损坏时立即中止，不落盘任何业务文件', () => {
  const cases = [
    ['no-manifest', [ { name: 'data/secret.key', data: Buffer.from('LEAK') } ]],
    ['bad-manifest', [
      { name: 'manifest.json', data: Buffer.from('{ broken json') },
      { name: 'data/secret.key', data: Buffer.from('LEAK') },
    ]],
    ['no-members', [
      { name: 'manifest.json', data: Buffer.from(JSON.stringify({ instanceId: 'x', createdAt: now.toISOString() })) },
      { name: 'data/secret.key', data: Buffer.from('LEAK') },
    ]],
  ] as const
  for (const [label, list] of cases) {
    const file = join(DIR, label + '.tar.gz')
    const target = join(DIR, label + '-restored')
    mkdirSync(target, { recursive: true })
    writeFileSync(file, gzipSync(createTar([...list])))
    const report = restorePackage({ file, targetDir: target })
    assert.ok(report.errors.length > 0, label)
    assert.deepEqual(report.restored, [], label + ' 不得落盘任何成员')
    assert.equal(existsSync(join(target, 'data/secret.key')), false, label)
  }
})

test('restorePackage：未列入清单的成员、含 . 或空字节的路径一律拒绝', () => {
  const target = join(DIR, 'unlisted-restored')
  mkdirSync(target, { recursive: true })
  const extra = { name: 'data/secret.key', data: Buffer.from('UNLISTED') }
  const dot = { name: 'data/./secret.key', data: Buffer.from('DOT') }
  const nul = { name: 'data/a\0b.txt', data: Buffer.from('NUL') }
  const file = join(DIR, 'unlisted.tar.gz')
  for (const entry of [extra, dot, nul]) {
    writeFileSync(file, gzipSync(createTar([
      { name: 'manifest.json', data: Buffer.from(JSON.stringify({ ...manifest, members: [] })) },
      entry,
    ])))
    const report = restorePackage({ file, targetDir: target })
    assert.match(report.errors.join(), entry === extra ? /未列入清单/ : /非法路径/)
    assert.deepEqual(report.restored, [])
  }
  assert.equal(existsSync(join(target, 'data/secret.key')), false)
  assert.equal(existsSync(join(target, 'data/a\0b.txt')), false)
})

test('collectEntries：台账损坏时不再打坏文件进包，清单标记 corrupted', async () => {
  const good = readFileSync(SERVICES_FILE, 'utf8')
  try {
    writeFileSync(SERVICES_FILE, '{ broken json', 'utf8')
    const res = await collectEntries({ db, date: now, instanceId: 'test-instance' })
    assert.equal(res.manifest.ledger?.status, 'corrupted')
    assert.equal(res.manifest.ledger?.source, SERVICES_FILE)
    assert.ok(res.manifest.ledger?.reason)
    assert.equal(res.entries.some((e) => e.name === SERVICES_MEMBER), false)
  } finally {
    writeFileSync(SERVICES_FILE, good, 'utf8')
  }
})
