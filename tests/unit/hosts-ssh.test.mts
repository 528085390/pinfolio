import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildSshCommand } from '../../web/pages/hosts/ssh.js'

test('buildSshCommand：普通 IPv4 / 主机名 / IPv6 / 带用户名', () => {
  assert.equal(buildSshCommand('203.0.113.10'), 'ssh 203.0.113.10')
  assert.equal(buildSshCommand('  edge-1.example.com  '), 'ssh edge-1.example.com')
  assert.equal(buildSshCommand('2001:db8::1'), 'ssh 2001:db8::1')
  assert.equal(buildSshCommand('203.0.113.10', 'ubuntu'), 'ssh ubuntu@203.0.113.10')
})

test('buildSshCommand：空值与参数注入（前导 -）被拒绝', () => {
  assert.equal(buildSshCommand(''), '')
  assert.equal(buildSshCommand('   \n\t  '), '')
  assert.equal(buildSshCommand('-oProxyCommand=id'), '')
  assert.equal(buildSshCommand('203.0.113.10', '-oUser=root'), '')
})

test('buildSshCommand：控制字符剥离与特殊字符 POSIX 单引号转义', () => {
  assert.equal(buildSshCommand('203.0.113.10\r\nwhoami'), 'ssh 203.0.113.10whoami')
  assert.equal(buildSshCommand("host;rm -rf /"), "ssh 'host;rm -rf /'")
  assert.equal(buildSshCommand("o'hare.example"), "ssh 'o'\\''hare.example'")
  assert.equal(buildSshCommand('10.0.0.1', "a'b"), "ssh 'a'\\''b@10.0.0.1'")
  assert.equal(buildSshCommand('host[0].example'), "ssh 'host[0].example'")
  assert.equal(buildSshCommand('[2001:db8::1]'), "ssh '[2001:db8::1]'")
})
