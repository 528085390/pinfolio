import assert from 'node:assert/strict'
import test from 'node:test'
import { searchNoteTags, usedNoteTags } from '../../web/pages/notes/tag-filter.js'

test('便签标签按频次和名称排列，搜索不改变原顺序或资产标签', () => {
  const tags = ['Beta', 'alpha', '2024', '标签', 'asset'].map((name, id) => ({
    id, name, color: '#aaa', notes: [1, 1, 3, 2, 0][id], assets: 5,
  }))
  const used = usedNoteTags(tags, 'en-US')
  assert.deepEqual(used.map(t => t.name), ['2024', '标签', 'alpha', 'Beta'])
  assert.deepEqual(searchNoteTags(used, '  #2024 '), [tags[2]])
  assert.deepEqual(searchNoteTags(used, 'A'), [tags[1], tags[0]])
  assert.deepEqual(searchNoteTags(used, '签'), [tags[3]])
  assert.deepEqual(searchNoteTags(used, 'asset'), [])
  assert.deepEqual(searchNoteTags(used, ''), used)
})
