// A3 Push 参数解析与令牌纯函数单测（server/monitor/push.ts）。
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PUSH_MAX_MSG_LEN,
  generatePushToken,
  hashPushToken,
  isPushTokenWellFormed,
  parsePushPayload,
} from '../../server/monitor/push.ts'

test('parsePushPayload：状态枚举收窄，未知状态拒绝而不是算 UP', () => {
  for (const up of ['1', 'up', 'OK', 'success']) {
    assert.deepEqual(parsePushPayload({ status: up }), { ok: true, status: 1, ping: null, msg: 'OK' })
  }
  for (const down of ['0', 'down', 'FAIL', 'error']) {
    assert.deepEqual(parsePushPayload({ status: down }), { ok: true, status: 0, ping: null, msg: 'OK' })
  }
  for (const bad of ['2', 'weird', '', null, true, {}]) {
    const r = parsePushPayload({ status: bad })
    assert.equal(r.ok, false)
    if (!r.ok) assert.equal(r.httpStatus, 400)
  }
})

test('parsePushPayload：消息长度与纯文本 body 上限、ping 边界', () => {
  const long = parsePushPayload({ msg: 'x'.repeat(PUSH_MAX_MSG_LEN + 1) })
  assert.equal(long.ok, false)
  assert.deepEqual(parsePushPayload({ msg: '  hello  ', status: 'up', ping: '42' }), {
    ok: true, status: 1, ping: 42, msg: 'hello',
  })
  assert.equal(parsePushPayload({ ping: '-1' }).ok, true)
  assert.equal(parsePushPayload({ rawText: 'y'.repeat(5000) }).ok, false)
  assert.deepEqual(parsePushPayload({ rawText: 'text body' }), { ok: true, status: 1, ping: null, msg: 'text body' })
})

test('令牌签发与哈希：每项独立、可轮换，哈希不含明文', () => {
  const a = generatePushToken()
  const b = generatePushToken()
  assert.match(a, /^pb_push_/)
  assert.notEqual(a, b)
  assert.equal(isPushTokenWellFormed(a), true)
  assert.equal(isPushTokenWellFormed(''), false)
  assert.equal(isPushTokenWellFormed('x'.repeat(257)), false)
  assert.equal(hashPushToken(a).startsWith('sha256:'), true)
  assert.equal(hashPushToken(a).includes(a), false)
  assert.notEqual(hashPushToken(a), hashPushToken(b))
})

test('pruneRateMap：写入时惰性清理过期条目并限制容量', async () => {
  const { pruneRateMap, PUSH_MAX_RATE_ENTRIES } = await import('../../server/monitor/push.ts')
  const map = new Map<number, number>()
  for (let i = 1; i <= 20; i++) map.set(i, 1000 + i)
  pruneRateMap(map, 6000, 1000)
  assert.equal(map.size, 0, '超过 minIntervalMs 的条目全部过期')

  // 时钟回退 / 极端高基数时也要按最旧淘汰，不能无限增长
  for (let i = 1; i <= PUSH_MAX_RATE_ENTRIES + 50; i++) map.set(i, i)
  pruneRateMap(map, 1, 999999)
  assert.equal(map.size, PUSH_MAX_RATE_ENTRIES)
  assert.equal(map.has(1), false, '最旧的条目先被淘汰')
  assert.equal(map.has(PUSH_MAX_RATE_ENTRIES + 50), true)
})
