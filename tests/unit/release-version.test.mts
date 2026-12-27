import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import pkg from '../../package.json' with { type: 'json' }

const { version } = pkg
const root = new URL('../../', import.meta.url)
const read = (path: string) => readFileSync(new URL(path, root), 'utf8')

test('发布手册、PG17 示例和双语部署升级指南指向同一 SSH 镜像', () => {
  assert.match(version, /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/)
  const image = `pinfolio:${version}-ssh`
  assert.equal(read('docs/release.md').match(/^当前目标镜像为 `([^`]+)`/m)?.[1], image)
  const compose = read('deploy/pg17/compose.pg17.example.yml')
  assert.equal(compose.match(/^ +image: (pinfolio:\S+)/m)?.[1], image)
  for (const path of ['docs/deploy.md', 'docs/deploy.zh.md', 'docs/upgrade.md', 'docs/upgrade.zh.md']) {
    assert.equal(read(path).match(/`(pinfolio:[\d.]+-ssh)`/)?.[1], image, path)
  }
})

test('双语 README 的升级提示与根包版本一致', () => {
  assert.equal(read('README.md').match(/Upgrading to ([\d.]+)\?/)?.[1], version)
  assert.equal(read('README.zh.md').match(/升级到 ([\d.]+)/)?.[1], version)
})

test('根包版本对应首个版本条目，发布说明只包含该条目正文', () => {
  const changes = read('CHANGELOG.md').replaceAll('\r\n', '\n')
  const sections = changes.split(/^## /m).slice(1)
  assert.match(sections[0], /^\[未发布\]/)
  assert.equal(sections[1].match(/^\[([^\]]+)\]/)?.[1], version)
  assert.equal(sections.filter(section => section.startsWith(`[${version}]`)).length, 1)
  const notes = execFileSync(process.execPath, ['tools/release-notes.mjs', `v${version}`], {
    cwd: root, encoding: 'utf8',
  })
  assert.ok(notes.trim(), '发布说明不能为空')
  assert.equal(notes.trim(), sections[1].split('\n').slice(1).join('\n').trim())
})
