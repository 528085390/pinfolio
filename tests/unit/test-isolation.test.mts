// A0 测试隔离护栏：纯函数 + 外部实例准入校验，不碰真实库。
import test from 'node:test'
import assert from 'node:assert/strict'
import { isTestMode } from '../../server/test-mode.ts'
import { isIsolatedDataDir } from '../../server/snapshot/target.ts'
import { assertExternalInstance, isolatedEnv, isLoopbackBase } from '../isolation.mjs'

test('isTestMode：只认显式开关，缺省关闭', () => {
  assert.equal(isTestMode({}), false)
  assert.equal(isTestMode({ PINBOARD_TEST_MODE: '' }), false)
  assert.equal(isTestMode({ PINBOARD_TEST_MODE: '0' }), false)
  assert.equal(isTestMode({ PINBOARD_TEST_MODE: '1' }), true)
  assert.equal(isTestMode({ PINBOARD_TEST_MODE: 'TRUE' }), true)
  assert.equal(isTestMode({ PINBOARD_TEST_MODE: 'yes' }), true)
})

test('isIsolatedDataDir：只有 <root>/data 算个人库，其它目录都是隔离实例', () => {
  assert.equal(isIsolatedDataDir({ root: '/app', dataDir: '/app/data' }), false)
  assert.equal(isIsolatedDataDir({ root: '/app', dataDir: '/app/data/' }), false)
  // Windows 折叠大小写并识别反斜杠，POSIX 路径区分大小写且反斜杠是普通字符。
  if (process.platform === 'win32') {
    assert.equal(isIsolatedDataDir({ root: 'C:\\app', dataDir: 'c:\\APP\\DATA\\' }), false)
  } else {
    assert.equal(isIsolatedDataDir({ root: '/app', dataDir: '/app/DATA/' }), true)
    assert.equal(isIsolatedDataDir({ root: '/app', dataDir: '/app\\data' }), true)
  }
  assert.equal(isIsolatedDataDir({ root: '/app', dataDir: '/tmp/pinfolio-e2e-1' }), true)
  assert.equal(isIsolatedDataDir({ root: '/app', dataDir: '/app/tests/e2e-data' }), true)
})

test('isolatedEnv：关掉后台任务、历史导入、外部存储、快照写入与公网地址', () => {
  const env = isolatedEnv({ dataDir: '/tmp/pinfolio-e2e-x', port: 7791, password: 'e2e-password' })
  assert.equal(env.PINBOARD_DATA, '/tmp/pinfolio-e2e-x')
  assert.equal(env.PINBOARD_TEST_MODE, '1')
  assert.equal(env.PINBOARD_PASSWORD, 'e2e-password')
  assert.equal(env.PINBOARD_TOKEN, '')
  assert.equal(env.PINBOARD_SNAPSHOT, '')
  assert.equal(env.PORT, '7791')
  assert.equal(env.HOST, '127.0.0.1')
  assert.equal(env.MAIL_SYNC, '0')
  assert.equal(env.BACKUP, '0')
  assert.equal(env.KUMA_DIR, '')
  assert.equal(env.KUMA_DB_PATH, '')
  assert.equal(env.S3_DRIVER, 'local')
  for (const k of ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'ATTACHMENTS_QUOTA_BYTES', 'TRUST_PROXY', 'E2E_BASE', 'MAIL_E2E_BASE']) {
    assert.equal(env[k], '', k)
  }
})

test('isLoopbackBase：只放行回环地址', () => {
  for (const ok of ['http://127.0.0.1:7791', 'http://localhost:7791', 'http://[::1]:7791']) {
    assert.equal(isLoopbackBase(ok), true, ok)
  }
  for (const bad of ['http://pinfolio.raylx.top', 'http://192.168.1.10:7788', 'ftp://127.0.0.1', 'not-a-url', '']) {
    assert.equal(isLoopbackBase(bad), false, bad)
  }
})

test('assertExternalInstance：隔离实例 + 自带 token 放行', () => {
  const base = 'http://127.0.0.1:7791'
  assert.doesNotThrow(() => assertExternalInstance({
    base, health: { ok: true, isolated: true, testMode: false }, token: 'pb_test',
  }))
  assert.doesNotThrow(() => assertExternalInstance({
    base, health: { ok: true, isolated: false, testMode: true }, token: 'pb_test',
  }))
})

test('assertExternalInstance：非回环、个人库、缺身份、坏健康都拒绝', () => {
  const base = 'http://127.0.0.1:7791'
  assert.throws(() => assertExternalInstance({
    base: 'https://pinfolio.raylx.top', health: { ok: true, isolated: true }, token: 'pb_test',
  }), /回环/)
  assert.throws(() => assertExternalInstance({
    base, health: { ok: true, isolated: false, testMode: false }, token: 'pb_test',
  }), /隔离/)
  assert.throws(() => assertExternalInstance({
    base, health: { ok: true, isolated: true }, token: '',
  }), /PINBOARD_TOKEN/)
  assert.throws(() => assertExternalInstance({
    base, health: { ok: false, isolated: true }, token: 'pb_test',
  }), /ok:true/)
  assert.throws(() => assertExternalInstance({
    base, health: null, token: 'pb_test',
  }), /ok:true/)
})
