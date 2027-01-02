import test from 'node:test'
import assert from 'node:assert/strict'
import { applyNoteScopeBatch } from '../../web/lib/note-stats.js'
import type { Stats } from '../../web/lib/api/types.js'
import type { BatchScopeResult } from '../../web/lib/api/notes.js'

const base: Stats = {
  notes: 20, archived: 1, notesNormal: 4, notesProjectOnly: 15, notesProjectOnlyOrphan: 0,
  notesDone: 0, notesPending: 19, assets: 0, active: 0, totalValue: 0, expiringSoon: 0, expired: 0, expiring: [],
}
const result = (items: BatchScopeResult['results'], scope: BatchScopeResult['scope']): BatchScopeResult => ({
  scope, results: items,
  summary: { total: items.length, succeeded: items.filter((r) => r.ok).length, failed: items.filter((r) => !r.ok).length },
})

test('applyNoteScopeBatch: single, batch, partial failure and reverse moves update visible counts', () => {
  const moved = applyNoteScopeBatch(base, result([
    { id: 1, ok: true, scope: 'project_only', previousScope: 'normal', version: 2, projects: [] },
    { id: 2, ok: true, scope: 'project_only', previousScope: 'normal', version: 2, projects: [] },
  ], 'project_only'))
  assert.equal(moved.notesNormal, 2)
  assert.equal(moved.notesProjectOnly, 17)
  const partial = applyNoteScopeBatch(base, result([
    { id: 1, ok: true, scope: 'project_only', previousScope: 'normal', version: 2, projects: [] },
    { id: 2, ok: false, code: 'no_active_project', error: 'x' },
    { id: 3, ok: false, code: 'conflict', error: 'y', currentVersion: 5 },
  ], 'project_only'))
  assert.equal(partial.notesNormal, 3)
  assert.equal(partial.notesProjectOnly, 16)
  const reversed = applyNoteScopeBatch(base, result([
    { id: 9, ok: true, scope: 'normal', previousScope: 'project_only', version: 3, projects: [] },
  ], 'normal'))
  assert.equal(reversed.notesNormal, 5)
  assert.equal(reversed.notesProjectOnly, 14)
  const noop = applyNoteScopeBatch(base, result([
    { id: 9, ok: true, scope: 'normal', previousScope: 'normal', version: 3, projects: [] },
  ], 'normal'))
  assert.equal(noop, base)
})
