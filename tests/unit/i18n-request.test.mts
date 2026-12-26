import assert from 'node:assert/strict'
import test from 'node:test'
import { withLocale } from '../../server/i18n.js'
import { validateOutboundBody } from '../../server/contexts/monitoring/domain/outbound.js'
import { explainPolicy } from '../../server/contexts/monitoring/domain/policy.js'
import { normalizeSteps } from '../../server/contexts/monitoring/domain/recipe.js'
import { renderMonitorSnapshot } from '../../server/contexts/monitoring/infrastructure/snapshot.js'
import type { MonitorRow } from '../../server/contexts/monitoring/domain/types.js'
import { AttachmentUploadBusyError } from '../../server/attachments/constants.js'

test('请求语言决定出站校验、策略和步骤文案，用户提供的标签保持原样', async () => {
  const describe = async () => {
    await Promise.resolve()
    const result = validateOutboundBody(null)
    assert.equal(result.ok, false)
    return [
      result.error,
      explainPolicy({ selfStatus: 'invalid' }),
      explainPolicy({ any: [false, { selfDownCount: { gte: 3 } }] }),
      ...normalizeSteps([{ type: 'http' }, { type: 'command', label: '自定义动作' }]).map(step => step.label),
      new AttachmentUploadBusyError(4).message,
    ]
  }
  const [en, zh] = await Promise.all([withLocale('en', describe), withLocale('zh', describe)])
  assert.deepEqual(en, [
    'Outbound mode must be direct or proxy',
    'Invalid status for this monitor',
    'Never or Consecutive failures ≥ 3',
    'Send an HTTP request',
    '自定义动作',
    'Concurrent upload limit reached (4). Try again later.',
  ])
  assert.deepEqual(zh, [
    '出站模式只能是 direct 或 proxy',
    '自身状态 非法',
    '从不 或 连续失败 ≥ 3 次',
    '发一个 HTTP 请求',
    '自定义动作',
    '当前上传并发已达上限（4），请稍后重试',
  ])
})

test('观测快照只翻译说明文字，保留分组、名称和匹配关键词', () => {
  const row = {
    id: 1, type: 'http', active: 0, group_name: '本机', name: '内部站点',
    url: 'https://example.test', keyword: '运行中', interval: 60, timeout: 10, maxretries: 1,
  } as MonitorRow
  const render = () => renderMonitorSnapshot([row, { ...row, id: 2, group_name: '', type: 'port' }], new Map())
  const en = withLocale('en', render)
  assert.match(en, /^# Monitoring snapshot/)
  assert.ok(en.includes('## 本机 (1)'))
  assert.ok(en.includes('内部站点 | HTTP | https://example.test  Keyword: “运行中”'))
  assert.ok(en.includes('Ungrouped: 1'))
  assert.ok(en.includes('TCP port'))
  assert.ok(en.includes(' (disabled)'))
  const zh = render()
  assert.match(zh, /^# 观测台快照/)
  assert.ok(zh.includes('## 本机（1 项）'))
  assert.ok(zh.includes('内部站点 | HTTP | https://example.test　关键词「运行中」'))
  assert.ok(zh.includes('未分组 1 个'))
  assert.ok(zh.includes('TCP 端口'))
  assert.ok(zh.includes('（已停用）'))
})
