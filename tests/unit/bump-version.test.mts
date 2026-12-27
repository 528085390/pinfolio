import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import pkg from '../../package.json' with { type: 'json' }

const files = [
  'package.json', 'CHANGELOG.md', 'README.md', 'README.zh.md', 'docs/release.md',
  'docs/deploy.md', 'docs/deploy.zh.md', 'docs/upgrade.md', 'docs/upgrade.zh.md',
  'deploy/pg17/compose.pg17.example.yml',
]
const [major, minor, patch] = pkg.version.split('.').map(Number)
const next = [major, minor, patch + 1].join('.')

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'pinfolio-bump-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  for (const path of [...files, 'tools/bump-version.mjs', 'tools/release-notes.mjs',
    'tests/unit/release-version.test.mts', 'docker-compose.yml', 'deploy/pg17/basebackup.sh',
    'deploy/pg17/pitr-restore.sh', 'deploy/pg17/postgresql.conf']) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true })
    copyFileSync(new URL('../../' + path, import.meta.url), join(cwd, path))
  }
  // 继承外层 Node 测试上下文会让副本的 --test 静默跳过。
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const run = (...args: string[]) => execFileSync(process.execPath, args, { cwd, env, encoding: 'utf8', stdio: 'pipe' })
  const snapshot = () => Object.fromEntries(files.map(path => [path, readFileSync(join(cwd, path), 'utf8')]))
  return { cwd, run, snapshot, bump: (...args: string[]) => run('tools/bump-version.mjs', ...args) }
}

test('预演不落盘，升版后原一致性套件通过，重跑保留人工说明与历史', t => {
  const { cwd, run, snapshot, bump } = fixture(t)
  const log = join(cwd, 'CHANGELOG.md')
  writeFileSync(log, snapshot()['CHANGELOG.md'].replace(/\r?\n/g, '\r\n'))
  const before = snapshot()
  assert.match(bump('--dry-run', next), /CHANGELOG.md/)
  assert.deepEqual(snapshot(), before)
  bump(next)
  const after = snapshot()
  for (const path of files) assert.notEqual(after[path], before[path], path)
  const changes = after['CHANGELOG.md']
  assert.equal(changes.replace(/\r\n/g, '').includes('\n'), false)
  const [pending, history] = before['CHANGELOG.md'].split('## [' + pkg.version + ']')
  assert.ok(changes.startsWith(pending + '## [' + next + ']'))
  assert.ok(changes.endsWith('## [' + pkg.version + ']' + history))
  assert.match(run('--test', '--test-reporter=tap', 'tests/unit/release-version.test.mts'), /# pass [1-9]/)
  const publish = (tag: string) => run('tools/release-notes.mjs', tag, '--for-release')
  assert.throws(() => publish('v' + pkg.version), /标签与根包版本不符/)
  assert.throws(() => publish('v' + next), /占位符/)
  writeFileSync(log, changes.replace(/TODO\(pinfolio-release\).*/, '人工补充的说明'))
  assert.equal(publish('v' + next).trim(), '- 人工补充的说明')
  const edited = snapshot()
  assert.match(bump(next), /0 files/)
  assert.deepEqual(snapshot(), edited)
})

test('非法输入、降级和版本漂移均在写入前失败', t => {
  const { cwd, bump, snapshot } = fixture(t)
  const before = snapshot()
  for (const arg of ['', 'v1.2.3', '1.2', '01.2.3', '1.2.3-beta', '0.0.0', '--unknown']) {
    assert.throws(() => bump(arg))
  }
  assert.throws(() => bump(next, '--force'))
  assert.deepEqual(snapshot(), before)
  writeFileSync(join(cwd, 'docs/upgrade.zh.md'), '## 无法定位')
  const drift = snapshot()
  assert.throws(() => bump(next), /upgrade.zh.md/)
  assert.deepEqual(snapshot(), drift)
})

test('升版替换中途失败时列出已改文件并恢复原件，回滚失败时保留可恢复副本', t => {
  const { cwd, run, snapshot } = fixture(t)
  const before = snapshot()
  const temps = () => readdirSync(cwd, { recursive: true, encoding: 'utf8' }).filter(path => path.includes('.bump-'))
  // 只在副本的子进程注入文件系统故障，第三次替换失败，另测首次回滚也失败。
  function failAt(calls: number[]) {
    writeFileSync(join(cwd, 'fault.cjs'), `
      const fs = require('node:fs')
      const rename = fs.renameSync
      let count = 0
      fs.renameSync = (...args) => {
        if (${JSON.stringify(calls)}.includes(++count)) throw Error('injected rename failure')
        return rename(...args)
      }
      require('node:module').syncBuiltinESMExports()
    `)
    return () => run('--require', './fault.cjs', 'tools/bump-version.mjs', next)
  }
  assert.throws(failAt([3]), /失败前已替换文件：package\.json, README\.md[\s\S]+已回滚：package\.json/)
  assert.deepEqual(snapshot(), before)
  assert.deepEqual(temps(), [])
  assert.throws(failAt([3, 4]), /回滚失败：README\.md，原件保留在 .*original/)
  const original = temps().filter(path => path.endsWith('original'))
  assert.equal(original.length, 1)
  assert.equal(readFileSync(join(cwd, original[0]), 'utf8'), before['README.md'])
  assert.equal(snapshot()['package.json'], before['package.json'])
})
