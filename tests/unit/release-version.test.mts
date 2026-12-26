import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import pkg from '../../package.json' with { type: 'json' }

test('发布目标镜像和最新变更条目与根包版本一致', () => {
  const { version } = pkg
  assert.match(version, /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/)
  const root = new URL('../../', import.meta.url)
  const guide = readFileSync(new URL('docs/release.md', root), 'utf8')
  assert.equal(guide.match(/^当前目标镜像为 `([^`]+)`/m)?.[1], `pinfolio:${version}-ssh`)

  const changes = readFileSync(new URL('CHANGELOG.md', root), 'utf8')
  assert.equal(changes.match(/^## \[(\d[^\]]*)\]/m)?.[1], version)
  const notes = execFileSync(process.execPath, ['tools/release-notes.mjs', `v${version}`], {
    cwd: root, encoding: 'utf8',
  })
  assert.ok(notes.trim(), '发布说明不能为空')
})
