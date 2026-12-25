import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('到期统计不受预览和前 50 条限制，排除退役项', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pinfolio-stats-'))
  process.env.PINBOARD_DATA = dir
  const { db, run } = await import('../../server/db.js')
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const { metaRoute } = await import('../../server/routes/meta.js')
  const add = (days: number, status = 'active') => {
    const date = new Date()
    date.setDate(date.getDate() + days)
    run('INSERT INTO assets (name, kind, status, expires_at, created_at, updated_at) VALUES (?,?,?,?,?,?)',
      'test', 'other', status, date.toLocaleDateString('sv-SE'), '', '')
  }
  for (let i = 0; i < 51; i++) add(-1)
  for (const day of [0, 1, 30, 31]) add(day)
  add(1, 'retired')
  add(-1, 'retired')
  const stats = await (await metaRoute.request('/stats')).json()
  assert.equal(stats.expired, 51)
  assert.equal(stats.expiringSoon, 3)
  assert.equal(stats.expiring.length, 8)
  assert.equal(stats.expiring[0].days, -1)
})
