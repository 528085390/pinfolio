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
  assert.match(render('pinboard.db', 'host-services.json'), /清单列有数据库快照.*未确认服务台账/)
})
test('台账按成员名判断，外部桶始终单独备份', () => {
  for (const path of ['services.json', 'data/services.json']) {
    assert.match(render(path), /清单列有服务台账.*外部对象存储桶/)
  }
})
