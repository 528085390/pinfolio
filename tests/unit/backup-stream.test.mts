// B5 流式备份、原子发布、边车/流式清单读取与并发互斥回归
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DIR = mkdtempSync(join(tmpdir(), 'pinfolio-b5-'))
process.env.PINBOARD_DATA = DIR
process.env.BACKUP_DIR = join(DIR, 'backups')
process.env.S3_DRIVER = 'local'

const { db } = await import('../../server/db.js')
const local = await import('../../server/backup/local.js')
const { runBackup, isBackupRunning, backupStatus } = await import('../../server/backup/run.js')
const { readManifestEntryFromTarGz } = await import('../../server/backup/tar.js')
const { restorePackage } = await import('../../server/backup/restore.js')

after(() => { try { rmSync(DIR, { recursive: true, force: true }) } catch { /* ignore */ } })

test('buildPackageFile + publishLocal：流式打包、边车清单、无残留临时文件且可完整恢复', async () => {
  mkdirSync(join(DIR, 'uploads'), { recursive: true })
  const payload = Buffer.alloc(128 * 1024, 0x42)
  writeFileSync(join(DIR, 'uploads', '1.bin'), payload)

  const pkg = await local.buildPackageFile(db, new Date('2026-12-25T10:00:00Z'), 'inst-b5')
  assert.ok(existsSync(pkg.tmpFile))
  assert.ok(pkg.size > 0)
  assert.match(pkg.sha256, /^[a-f0-9]{64}$/)

  const { file } = local.publishLocal(pkg)
  assert.ok(existsSync(file))
  assert.ok(existsSync(file + '.manifest.json'))
  assert.equal(readdirSync(local.BACKUP_DIR).filter((n) => n.startsWith('.tmp-')).length, 0)

  // 有边车清单时直接读取
  const m1 = await local.readManifestAsync(pkg.name)
  assert.equal(m1?.instanceId, 'inst-b5')
  assert.ok(m1?.members.some((m) => m.name === 'data/uploads/1.bin' && m.size === payload.length))

  // 删掉边车后，流式只解第一个成员仍能读取清单
  rmSync(file + '.manifest.json')
  const raw = await readManifestEntryFromTarGz(file)
  assert.ok(raw)
  assert.equal(JSON.parse(raw!).instanceId, 'inst-b5')
  const m2 = await local.readManifestAsync(pkg.name)
  assert.equal(m2?.instanceId, 'inst-b5')

  // 完整恢复校验 sha256
  const restoreDir = mkdtempSync(join(tmpdir(), 'pinfolio-b5-restore-'))
  try {
    const report = restorePackage({ file, targetDir: restoreDir, currentDataDir: DIR })
    assert.deepEqual(report.errors, [])
    assert.ok(report.restored.includes('pinboard.db'))
    assert.ok(report.restored.includes('data/uploads/1.bin'))
  } finally {
    rmSync(restoreDir, { recursive: true, force: true })
  }
})

test('runBackup：并发触发被互斥拒绝，结束后锁释放', async () => {
  const [r1, r2] = await Promise.all([
    runBackup(db, { only: 'local', date: new Date('2026-12-25T11:00:00Z') }),
    runBackup(db, { only: 'local', date: new Date('2026-12-25T11:01:00Z') }),
  ])
  const results = [r1.local, r2.local]
  const okCount = results.filter((r) => r?.ok).length
  const busyCount = results.filter((r) => r && !r.ok && /正在运行/.test(r.error || '')).length
  assert.equal(okCount, 1)
  assert.equal(busyCount, 1)
  assert.equal(isBackupRunning(), false)
})

test('SQLite 发布后清理、统计异常只告警，返回和落库都保持成功', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  const fail = () => { throw new Error('EACCES: private path') }
  const proto = local.LocalBackupStorageAdapter.prototype
  t.mock.method(proto, 'pruneLocal', fail)
  const list = t.mock.method(proto, 'listLocal', fail)
  const result = await runBackup(db, { only: 'local', date: new Date('2026-12-25T11:02:00Z') })
  list.mock.restore()
  assert.equal(result.local?.ok, true)
  assert.equal(result.local?.count, undefined)
  assert.deepEqual(backupStatus(db).local.state, result.local)
  assert.deepEqual(warn.mock.calls.map(c => c.arguments), [
    ['[backup] Could not prune local archives'], ['[backup] Could not count local archives'],
  ])
})

test('H4：writeTarStream 下游流中途触发 ENOSPC 不崩溃且中断写入；备份失败持久化且释放互斥锁', async () => {
  const { Writable } = await import('node:stream')
  const { writeTarStream } = await import('../../server/backup/tar.js')
  const unhandled: unknown[] = []
  const onUnhandled = (err: unknown) => unhandled.push(err)
  process.on('unhandledRejection', onUnhandled)
  try {
    let chunks = 0
    const broken = new Writable({
      write(_chunk, _enc, cb) {
        chunks++
        if (chunks === 2) cb(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }))
        else cb()
      },
    })
    broken.on('error', () => { /* 模拟上游 finishPromise 已挂 error 监听 */ })
    await assert.rejects(
      () => writeTarStream([{ name: 'a.bin', size: 64, data: Buffer.alloc(64, 1) }], broken),
      /ENOSPC/,
    )
    // 让 runBackup 面对损坏的 BACKUP_DIR（普通文件占坑），验证失败状态落库且锁释放
    const backupDir = local.BACKUP_DIR
    const bak = backupDir + '-bak-h4'
    const { renameSync } = await import('node:fs')
    renameSync(backupDir, bak)
    writeFileSync(backupDir, 'not-a-dir')
    try {
      const r = await runBackup(db, { only: 'local', date: new Date('2026-12-25T12:00:00Z') })
      assert.equal(r.local?.ok, false)
      assert.match(r.local?.error || '', /打包失败/)
      assert.equal(isBackupRunning(), false)
      const row = db.prepare("SELECT value FROM settings WHERE key = 'backup.local.state'").get() as { value: string }
      assert.equal(JSON.parse(row.value).ok, false)
      const status = backupStatus(db)
      assert.equal(status.backend, 'sqlite')
      assert.equal(status.capabilities.remote, true)
      assert.equal(status.local.listError, true)
      assert.equal(status.local.count, null)
      assert.deepEqual(status.local.state, r.local)
      assert.deepEqual(status.local.lastFailure, r.local)
      assert.equal(status.local.lastSuccess?.at, '2026-12-25T11:02:00.000Z')
    } finally {
      rmSync(backupDir, { force: true })
      renameSync(bak, backupDir)
    }
    await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(unhandled, [])
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})
