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
