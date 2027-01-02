import test from 'node:test'
import assert from 'node:assert/strict'
import {
  isSensitiveNoteContent,
  noteHeading,
  noteSummary,
  redactPreviewSecrets,
  shouldMaskNotePreview,
} from '../../shared/note-preview.js'

test('noteHeading: only Markdown headings, skips code fences, never falls back to body', () => {
  assert.equal(noteHeading('# 部署清单\n\n正文'), '部署清单')
  assert.equal(noteHeading('```\n# 注释\n```\n## 真正的标题'), '真正的标题')
  assert.equal(noteHeading('未命名正文第一行\n第二行'), '')
  assert.equal(noteHeading('#工作 不是标题'), '')
  assert.equal(noteHeading('# https://example.invalid/reset?token=SECRET'), '[链接已脱敏]')
  assert.equal(noteHeading(''), '')
})

test('redactPreviewSecrets / noteSummary: secret links, tokens and key=value are masked before display', () => {
  const content = 'https://example.invalid/reset?token=TOPSECRET123\npassword: hunter2\npb_ABCDEFGHIJKLMNOPQRSTUVWX'
  const summary = noteSummary(content)
  assert.doesNotMatch(summary, /TOPSECRET123|hunter2|ABCDEFGHIJKLMNOP/)
  assert.match(summary, /链接已脱敏/)
  assert.equal(redactPreviewSecrets('Authorization: Bearer abc.def.ghi'), 'Authorization: ***')
  assert.equal(redactPreviewSecrets('plain text #tag'), 'plain text #tag')
  // 脱敏摘要保留可读的非敏感文字，供普通预览与选择器区分
  assert.equal(noteSummary('  hello   world  \nsecond line'), 'hello world second line')
  assert.ok(noteSummary('x'.repeat(400)).length <= 73)
})

test('isSensitiveNoteContent / shouldMaskNotePreview: untitled or sensitive collapses, titled docs stay expanded', () => {
  const plainUntitled = '普通随手记 some text'
  const secretUrl = 'https://example.invalid/s/secret-path-token'
  const titledDoc = '# 公开文档\n\n正常说明'
  const titledWithSecret = '# 含密文档\n\n' + secretUrl
  assert.equal(isSensitiveNoteContent(plainUntitled), false)
  assert.equal(isSensitiveNoteContent(secretUrl), true)
  assert.equal(isSensitiveNoteContent('password: abc123'), true)
  assert.equal(isSensitiveNoteContent('Authorization: Bearer abc.def.ghi'), true)
  assert.equal(isSensitiveNoteContent('![img](/api/attachments/12)'), false)
  assert.equal(isSensitiveNoteContent('NS45_ALPHA_HEADING_' + 'A'.repeat(90)), false)
  assert.equal(shouldMaskNotePreview(plainUntitled, 0), true, 'untitled notes collapse by default')
  assert.equal(shouldMaskNotePreview(plainUntitled, 1), false, 'untitled notes with attachments keep media preview')
  assert.equal(shouldMaskNotePreview(titledDoc, 0), false)
  assert.equal(shouldMaskNotePreview(titledWithSecret, 0), true, 'titled note containing a secret link still collapses')
})

test('redactPreviewSecrets: extended sensitive protocols, Chinese credential labels and localized labels', () => {
  const urls = [
    'postgres://user:pass_pg@db.internal:5432/app',
    'postgresql://admin:pg2_secret@db.internal/app',
    'mysql://root:my_secret@10.0.0.2:3306/db',
    'redis://:redis_secret@10.0.0.3:6379/0',
    'mongodb+srv://u:mongo_secret@cluster.example.invalid/app',
    'vless://11111111-2222-3333-4444-555555555555@node.example.invalid:443?sni=a',
    'vmess://eyJhZGQiOiIxLjIuMy40In0=',
    'trojan://trojan_secret@node.example.invalid:443',
    'ss://YWVzLTI1Ni1nY206c3Nfc2VjcmV0@node.example.invalid:8388',
    'hysteria2://hy2_secret@node.example.invalid:443',
    'ftp://ftpuser:ftp_secret@files.example.invalid/dir',
    'ws://token:ws_secret@stream.example.invalid/socket',
    'wss://token:wss_secret@stream.example.invalid/socket',
  ]
  for (const url of urls) {
    assert.equal(isSensitiveNoteContent(url), true, 'should detect: ' + url)
    const masked = redactPreviewSecrets(url)
    assert.equal(masked, '[链接已脱敏]', 'should redact: ' + url)
  }

  const zhLabels = [
    ['密码：zh_pass_123', '密码：***'],
    ['口令: zh_passphrase_456', '口令: ***'],
    ['密钥=zh_key_789', '密钥=***'],
    ['私钥：“my private val”', '私钥：***'],
    ['令牌：tok_zh_abc', '令牌：***'],
    ['凭证: cred_zh_xyz', '凭证: ***'],
    ['凭据：cred_zh_full', '凭据：***'],
  ] as const
  for (const [input, expected] of zhLabels) {
    assert.equal(isSensitiveNoteContent(input), true, 'should detect: ' + input)
    assert.equal(redactPreviewSecrets(input), expected, 'should redact: ' + input)
  }

  const enLabels = { privateKey: '[redacted private key]', link: '[redacted link]' }
  assert.equal(redactPreviewSecrets('https://example.invalid/s/abc', enLabels), '[redacted link]')
  assert.equal(
    redactPreviewSecrets('-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAB3Nza\n-----END OPENSSH PRIVATE KEY-----', enLabels),
    '[redacted private key]',
  )
  assert.equal(noteHeading('# https://example.invalid/s/abc', undefined, enLabels), '[redacted link]')
  assert.equal(noteSummary('https://example.invalid/s/abc', undefined, enLabels), '[redacted link]')
})
