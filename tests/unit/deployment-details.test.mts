import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { DeploymentDetails } from '../../web/pages/services/DeploymentDetails'
import type { ServiceRow } from '../../web/pages/services/model'

test('部署只展示有值的复制项，不输出其他配置', () => {
  const render = (path: string, port?: string) => renderToStaticMarkup(createElement(DeploymentDetails, {
    rows: [{ server: 's', srv: { name: 'host' }, path, port, note: 'private' } as ServiceRow],
  }))
  assert.equal(render(' ', ''), '')
  assert.doesNotMatch(render('/opt/app'), /复制端口|private/)
  assert.match(render('/opt/app', '80'), /复制路径.*80.*复制端口/)
})
