import test from 'node:test'
import assert from 'node:assert/strict'
import { extractNoteTitle, NOTE_SUMMARY_MAX_LENGTH } from '../../web/lib/note-summary.js'

test('extractNoteTitle：优先提取首个 Markdown 标题并去掉 # 号', () => {
  const md = [
    '前言段落，不应该压过真正的标题',
    '',
    '## 部署检查清单 ##',
    '',
    '### 二级小节',
  ].join('\n')
  assert.equal(extractNoteTitle(md), '部署检查清单')
})

test('extractNoteTitle：跳过代码块里的 # 注释', () => {
  const md = [
    '```bash',
    '# this is a shell comment',
    'echo hi',
    '```',
    '',
    '# 真正的标题',
  ].join('\n')
  assert.equal(extractNoteTitle(md), '真正的标题')
})

test('extractNoteTitle：#tag 不被当作 Markdown 标题，回落到首个非空行', () => {
  const md = '\n  \n#work 需要核对服务器账单\n更多正文'
  assert.equal(extractNoteTitle(md), '#work 需要核对服务器账单')
})

test('extractNoteTitle：8KB 长文仅返回截断后的短标题，不展开正文', () => {
  const body = '段落内容 '.repeat(1200)
  const md = `# 标题 ${'A'.repeat(120)}\n\n${body}`
  const title = extractNoteTitle(md)
  assert.equal(Array.from(title).length, NOTE_SUMMARY_MAX_LENGTH + 1)
  assert.ok(title.endsWith('…'))
  assert.ok(!title.includes('段落内容'))
})

test('extractNoteTitle：无标题的 8KB 长文取首个非空行并安全截断 emoji', () => {
  const line = '📌'.repeat(80)
  const md = `\n\n${line}\n第二行正文`
  const title = extractNoteTitle(md)
  const chars = Array.from(title)
  assert.equal(chars.length, NOTE_SUMMARY_MAX_LENGTH + 1)
  assert.equal(chars[0], '📌')
  assert.equal(chars[NOTE_SUMMARY_MAX_LENGTH], '…')
  assert.ok(!title.includes('第二行正文'))
})

test('extractNoteTitle：空白与仅代码块均安全处理', () => {
  assert.equal(extractNoteTitle(''), '')
  assert.equal(extractNoteTitle('   \n\t\r\n  '), '')
  assert.equal(extractNoteTitle('```\nconst x = 1\n```'), 'const x = 1')
})
