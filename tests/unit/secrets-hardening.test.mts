// B7 凭据保护与迁移幂等回归：不碰真实库，使用内存 SQLite 与虚构凭据。
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decryptText, deriveKey, encryptText, generateSecret, isEncrypted, redactSecrets } from '../../server/secrets/crypto.js'
import { migrateMonitorSecrets, migrateOutboundSecret, migrateSecrets } from '../../server/secrets/migrate.js'
import { initMonitorTables, MonitorStore } from '../../server/monitor/store.js'
import { viewOf } from '../../server/monitor/outbound-view.js'

test('redactSecrets：遮罩 enc:v1 密文、URL 密码与常见凭据键值', () => {
  const key = deriveKey(generateSecret())
  const enc = encryptText('super-secret-value', key)
  const msg = `err connecting socks5h://alice:myPass123@127.0.0.1:10808 token=abc123 password="xyz" ${enc}`
  const safe = redactSecrets(msg)
  assert.equal(safe.includes('myPass123'), false)
  assert.equal(safe.includes('abc123'), false)
  assert.equal(safe.includes('xyz'), false)
  assert.equal(safe.includes(enc), false)
  assert.ok(safe.includes('socks5h://alice:***@127.0.0.1:10808'))
  assert.ok(safe.includes('enc:***'))
})

test('migrateMonitorSecrets + migrateOutboundSecret：幂等加密且可原样解密', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pinfolio-b7-'))
  try {
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)')
    db.exec('CREATE TABLE mail_accounts (id INTEGER PRIMARY KEY, password TEXT)')
    initMonitorTables(db)

    const key = deriveKey(generateSecret())
    db.prepare(
      "INSERT INTO monitors (name, type, ssh_username, ssh_password, ssh_private_key, ssh_passphrase, ssh_auth_method, created_at, updated_at) VALUES (?, 'ssh', ?, ?, ?, ?, 'privateKey', ?, ?)",
    ).run('srv', 'root', 'pwd-plain', '-----BEGIN TEST KEY-----', 'phrase-plain', '2026-12-25T00:00:00Z', '2026-12-25T00:00:00Z')
    db.prepare("INSERT INTO settings (key, value) VALUES ('monitorOutboundProxy', ?)").run(
      JSON.stringify({ protocol: 'socks5h', host: '127.0.0.1', port: 10808, username: 'u', password: 'proxy-password' }),
    )

    // 首次迁移：加密
    const first = migrateSecrets(db, key, dir)
    assert.equal(first.monitors, 1)
    assert.equal(first.outbound, 1)

    const row = db.prepare('SELECT ssh_password, ssh_private_key, ssh_passphrase FROM monitors WHERE name = ?').get('srv') as any
    assert.ok(isEncrypted(row.ssh_password))
    assert.ok(isEncrypted(row.ssh_private_key))
    assert.ok(isEncrypted(row.ssh_passphrase))
    assert.equal(decryptText(row.ssh_password, key), 'pwd-plain')
    assert.equal(decryptText(row.ssh_private_key, key), '-----BEGIN TEST KEY-----')
    assert.equal(decryptText(row.ssh_passphrase, key), 'phrase-plain')

    const proxyRow = db.prepare("SELECT value FROM settings WHERE key = 'monitorOutboundProxy'").get() as any
    const parsed = JSON.parse(proxyRow.value)
    assert.ok(isEncrypted(parsed.password))
    assert.equal(decryptText(parsed.password, key), 'proxy-password')

    // 对外视图绝不回显密文或明文
    const view = viewOf({ monitorOutboundMode: 'proxy', monitorOutboundProxy: parsed })
    assert.equal(view.proxy?.hasPassword, true)
    assert.equal('password' in (view.proxy as any), false)

    // 重复执行：幂等，0 改动，密文不变
    const second = migrateSecrets(db, key, dir)
    assert.equal(second.monitors, 0)
    assert.equal(second.outbound, 0)
    assert.equal(migrateMonitorSecrets(db, key), 0)
    assert.equal(migrateOutboundSecret(db, key), 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('MonitorStore：绑定主密钥时写入 SSH 凭据自动加密', () => {
  const db = new DatabaseSync(':memory:')
  initMonitorTables(db)
  const key = deriveKey(generateSecret())
  const store = new MonitorStore(db, key)

  const id = store.insertMonitor({
    name: 'ssh-enc',
    type: 'ssh',
    hostname: '10.0.0.1',
    port: 22,
    ssh_username: 'ops',
    ssh_password: 'initial-password',
    ssh_private_key: 'test-key-material',
    ssh_passphrase: 'test-passphrase',
  })
  const inserted = store.getMonitorById(id)!
  assert.ok(isEncrypted(inserted.ssh_password))
  assert.equal(decryptText(inserted.ssh_password!, key), 'initial-password')
  assert.ok(isEncrypted(inserted.ssh_private_key))
  assert.equal(decryptText(inserted.ssh_private_key!, key), 'test-key-material')
  assert.ok(isEncrypted(inserted.ssh_passphrase))
  assert.equal(decryptText(inserted.ssh_passphrase!, key), 'test-passphrase')

  store.updateMonitor(id, { ssh_password: 'updated-password' })
  const updated = store.getMonitorById(id)!
  assert.ok(isEncrypted(updated.ssh_password))
  assert.equal(decryptText(updated.ssh_password!, key), 'updated-password')
})
