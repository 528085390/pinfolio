import test from 'node:test'
import assert from 'node:assert/strict'
import { buildRestoreCommand } from '../../web/pages/BackupPage.tsx'

test('PG 预检与演练只接受备份路径，预检显式附加 --dry-run', () => {
  const base = "node --import tsx tools/restore-drill.ts --backup 'data/backups/my file.tar.gz'"
  assert.equal(buildRestoreCommand('my file.tar.gz', 'preflight'), base + ' --dry-run')
  assert.equal(buildRestoreCommand('my file.tar.gz', 'drill'), base)
})

test('buildRestoreCommand：生成还原 SQLite 数据目录的 pnpm restore 命令', () => {
  const cmd = buildRestoreCommand('pinfolio-2026-12-26.tar.gz')
  assert.equal(cmd, 'pnpm restore -- --backup data/backups/pinfolio-2026-12-26.tar.gz --target data-restored --data-dir')
})

test('buildRestoreCommand：含空格、单引号、分号、命令替换或控制字符时安全转义/过滤', () => {
  assert.equal(
    buildRestoreCommand('my backup.tar.gz'),
    "pnpm restore -- --backup 'data/backups/my backup.tar.gz' --target data-restored --data-dir",
  )
  assert.equal(
    buildRestoreCommand("a'b;rm -rf /.tar.gz"),
    "pnpm restore -- --backup 'data/backups/a'\\''b;rm -rf /.tar.gz' --target data-restored --data-dir",
  )
  assert.equal(
    buildRestoreCommand('$(whoami).tar.gz'),
    "pnpm restore -- --backup 'data/backups/$(whoami).tar.gz' --target data-restored --data-dir",
  )
  assert.equal(
    buildRestoreCommand('bad\nname\r\t.tar.gz'),
    'pnpm restore -- --backup data/backups/badname.tar.gz --target data-restored --data-dir',
  )
})
