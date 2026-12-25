import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NowSection } from '../../web/components/monitor-drawer/NowSection'

function render(active: boolean, type: string, time?: string) {
  const latest = time ? { time, status: 1, msg: '', ping: null, tone: null } : null
  return renderToStaticMarkup(createElement(NowSection, { detail: { beats: [], latest }, m: { active, type } }))
}

test('暂停时不把历史正常状态当作当前状态', () => {
  const html = render(false, 'http', new Date().toISOString())
  assert.match(html, /已暂停.*历史心跳/)
  assert.doesNotMatch(html, /正常/)
})
test('无心跳和 Push 说明，坏时间不渲染为 NaN', () => {
  assert.match(render(true, 'http'), /尚无记录.*等待首次心跳/)
  const html = render(true, 'push', 'bad')
  assert.match(html, /尚无记录.*只接收外部上报/)
  assert.doesNotMatch(html, /NaN|正常/)
})
