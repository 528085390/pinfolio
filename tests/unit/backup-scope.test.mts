import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { BackupScope } from '../../web/pages/BackupPage'

function render(...names: string[]) {
  const members = names.map((name) => ({ name, size: 1, sha256: '' }))
  return renderToStaticMarkup(createElement(BackupScope, { members }))
}
test('旧包不推断完整性，主机关联配置不是服务台账', () => {
  assert.match(render(), /未确认数据库快照.*未确认服务台账/)
  assert.match(render('pinboard.db', 'host-services.json'), /清单列有 SQLite 数据库快照.*未确认服务台账/)
})
test('台账按成员名判断，外部桶始终单独备份', () => {
  for (const path of ['services.json', 'data/services.json']) {
    assert.match(render(path), /清单列有服务台账.*外部对象存储桶/)
  }
})
test('按成员区分 PG、SQLite 和有歧义的包，密钥与台账独立', () => {
  assert.match(render('pg-snapshot.json'), /清单列有 PostgreSQL 逻辑快照.*未确认服务台账.*未列出密钥/)
  assert.match(render('pinboard.db', 'data/secret.key'), /SQLite.*清单列有密钥/)
  assert.match(render('pinboard.db', 'pg-snapshot.json'), /未确认数据库快照/)
  assert.match(render('other/pg-snapshot.json'), /未确认数据库快照/)
})
test('PG 快照不代表有服务台账、对象或可用密钥', () => {
  const html = renderToStaticMarkup(createElement(BackupScope, {
    members: [{ name: 'pg-snapshot.json', size: 1, sha256: '' }],
    ledger: { status: 'ok', member: 'data/services.json', source: 'test' },
    external: { driver: 's3', credentialSource: 'env', objects: [{ key: 'a', bytes: 1, sha256: null }] },
  }))
  assert.match(html, /尚未验证恢复.*未确认服务台账.*1 个不在包内.*未列出密钥/)
  assert.doesNotMatch(html, /is-ok/)
})
