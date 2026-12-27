import assert from 'node:assert/strict'
import fs, { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { listBackupDir, pruneBackupDir } from '../../server/contexts/backup/infrastructure/local-retention.js'

test('备份目录不存在时不创建目录，也不清理', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pinfolio-retention-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  assert.deepEqual(pruneBackupDir(join(dir, 'missing'), 1), [])
  assert.deepEqual(readdirSync(dir), [])
})

test('主包被占用时跳过其清单，继续删除其他过期包且只返回成功项', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pinfolio-retention-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const busy = 'pinfolio-pg-2024-01-01T00-00-00-000Z.tar.gz'
  const expired = 'pinfolio-20250101-0000.tar.gz'
  const current = 'pinfolio-20260101-0000.tar.gz'
  const pair = (name: string) => [name, name + '.manifest.json']
  for (const name of [busy, expired, current].flatMap(pair)) writeFileSync(join(dir, name), name)
  const warn = t.mock.method(console, 'warn', () => {})
  const unlink = fs.unlinkSync
  const mock = t.mock.method(fs, 'unlinkSync', (path: fs.PathLike) => {
    if (path === join(dir, busy)) throw Object.assign(new Error('busy: ' + path), { code: 'EBUSY' })
    unlink(path)
  })
  syncBuiltinESMExports()
  try {
    assert.deepEqual(pruneBackupDir(dir, 1, current), [expired])
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
  }
  assert.deepEqual(readdirSync(dir).sort(), [...pair(busy), ...pair(current)].sort())
  assert.deepEqual(warn.mock.calls.map(c => c.arguments), [['[backup] Could not remove expired archive']])
})

test('混合目录按文件名时间合计份数，只移除过期包和对应清单', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pinfolio-retention-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const oldPg = 'pinfolio-pg-2024-02-29T23-59-59-001Z.tar.gz'
  const oldSqlite = 'pinfolio-20240302-0000.tar.gz'
  const newest = 'pinfolio-20261201-1000.tar.gz'
  const current = 'pinfolio-pg-2023-12-01T00-00-00-000Z.tar.gz'
  const kept = [
    current, current + '.manifest.json', newest, newest + '.manifest.json',
    '.tmp-pg-123.tar.gz', 'other.tar.gz', 'pinfolio-20260431-0000.tar.gz',
    'pinfolio-pg-2026-13-01T00-00-00-000Z.tar.gz', 'pinfolio-20260101-0000.tar.gz.manifest.json',
    'pre-migrate-1-20261020-030000.db', oldPg + '.manifest.json.bak',
  ]
  for (const name of [...kept, oldSqlite, oldPg, oldPg + '.manifest.json']) writeFileSync(join(dir, name), name)
  assert.deepEqual(pruneBackupDir(dir, 4, current), [])
  assert.deepEqual(pruneBackupDir(dir, 2, current), [oldPg, oldSqlite])
  assert.deepEqual(listBackupDir(dir).map(f => f.name).sort(), [
    current, newest, 'other.tar.gz', 'pinfolio-20260431-0000.tar.gz', 'pinfolio-pg-2026-13-01T00-00-00-000Z.tar.gz',
  ].sort())
  assert.deepEqual(readdirSync(dir).sort(), kept.sort())
  assert.deepEqual(pruneBackupDir(dir, 2, current), [])
})

test('目录、链接及其清单不参与清理，清单链接也不能被删除', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pinfolio-retention-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const folder = 'pinfolio-20991231-2359.tar.gz'
  const link = 'pinfolio-pg-2099-12-30T01-00-00-000Z.tar.gz'
  const archive = 'pinfolio-20260301-0300.tar.gz'
  const newer = 'pinfolio-20260401-0300.tar.gz'
  const target = join(dir, folder)
  mkdirSync(target)
  const type = process.platform === 'win32' ? 'junction' : 'dir'
  symlinkSync(target, join(dir, link), type)
  symlinkSync(target, join(dir, archive + '.manifest.json'), type)
  for (const name of [archive, newer, folder + '.manifest.json', link + '.manifest.json']) {
    writeFileSync(join(dir, name), name)
  }
  assert.deepEqual(pruneBackupDir(dir, 1), [archive])
  assert.deepEqual(listBackupDir(dir).map(f => f.name), [newer])
  assert.deepEqual(readdirSync(dir).sort(), [
    folder, folder + '.manifest.json', link, link + '.manifest.json', archive + '.manifest.json', newer,
  ].sort())
})
