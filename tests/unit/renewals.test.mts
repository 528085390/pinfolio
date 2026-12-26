import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bucketFor, checkReplay, workbench } from '../../server/contexts/assets/domain/renewals.js'
import { shanghaiDay, validDay } from '../../shared/expiry.js'
import { shouldScheduleSnapshot } from '../../server/snapshot/target.js'

test('上海跨日、严格日期、互斥边界、分币种参考价与重试冲突', () => {
  assert.equal(shanghaiDay(new Date('2026-01-31T16:00:00Z')), '2026-02-01')
  assert.equal(validDay('2026-02-29'), false)
  assert.equal(validDay('2024-02-29'), true)
  assert.deepEqual([-1,0,7,8,30,31,null].map(bucketFor), ['overdue','week','week','month','month',null,'invalid'])
  const base = { id: 1, name: 'a', currency: 'USD', price: 4, shownAt: null, snoozeUntil: null, due: '2026-02-01' }
  const result = workbench([base, base, { ...base, currency: 'CNY' }, { ...base, price: null, due: '2026-03-01' },
    { ...base, due: 'bad' }], '2026-02-01', 'all', 1, 0)
  assert.deepEqual({ ...result.subtotals }, { USD: 12, CNY: 4 })
  assert.equal(result.next30, 4)
  assert.equal(result.missingPrice, 1)
  assert.equal(result.counts.invalid, 1)
  assert.throws(() => checkReplay('a', 'b'))
  for (const path of ['/api/renewals','/api/assets/1/renewals']) {
    assert.ok(shouldScheduleSnapshot('POST', path, 200))
    assert.ok(!shouldScheduleSnapshot('POST', path, 409))
  }
})

test('隔离库续费分页、原子提醒、幂等、便签失败回滚', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'renewals-'))
  process.env.PINBOARD_DATA = dir
  const { db, run, get } = await import('../../server/db.js')
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  const { createContainer } = await import('../../server/bootstrap/container.js')
  const app = createContainer({ db, dataDir: dir }).assets.renewalsRoute
  const expectedDue = '2020-01-01'
  for (let i = 1; i <= 501; i++)
    run("INSERT INTO assets(name,kind,expires_at,created_at,updated_at) VALUES (?,'other',?,'a','a')", 'a' + i, expectedDue)
  run("INSERT INTO assets(name,kind,status,expires_at,created_at,updated_at) VALUES ('old','other','retired',?,'a','a')", expectedDue)
  run("INSERT INTO assets(name,kind,created_at,updated_at) VALUES ('none','other','a','a')")
  assert.equal((await (await app.request('/renewals')).json()).total, 501)
  for (const offset of [50, 500]) {
    const page = await (await app.request('/renewals?bucket=overdue&offset=' + offset)).json()
    assert.equal(page.items[0].id, offset + 1)
    assert.equal(page.total, 501)
  }
  const send = (body: object, reminder = false) => app.request('/assets/1/' + (reminder ? 'reminder' : 'renewals'),
    { method: reminder ? 'PUT' : 'POST', body: JSON.stringify(body) })
  for (const shown of [true, false]) assert.deepEqual(await (await send({ shown: true }, true)).json(), { shown })
  await send({ snoozeUntil: '2099-01-01' }, true)
  assert.deepEqual(await (await send({ shown: true }, true)).json(), { shown: false })
  const data = { expectedDue, newDue: '2030-01-01', requestId: 'repeat', noteContent: 'memo #test', currency: 'CNY', amountMinor: 1 }
  db.exec("CREATE TRIGGER fail_note BEFORE INSERT ON notes BEGIN SELECT RAISE(ABORT,'fail note'); END")
  const clean = createContainer({ db, dataDir: dir }).assets.renewalsRoute
  app.onError((_e, c) => c.text('failed', 500))
  assert.equal((await send(data)).status, 500)
  assert.equal(get('SELECT expires_at FROM assets WHERE id=1').expires_at, expectedDue)
  assert.equal(get('SELECT count(*) n FROM asset_renewals').n, 0)
  assert.equal(get('SELECT snooze_until FROM renewal_reminders').snooze_until, '2099-01-01')
  db.exec('DROP TRIGGER fail_note')
  const [a,b] = await Promise.all([send(data), send(data)])
  assert.equal(a.status, 200)
  const record = await a.json()
  assert.deepEqual(await b.json(), record)
  assert.equal(get('SELECT count(*) n FROM notes WHERE asset_id=1').n, 1)
  assert.equal(get('SELECT count(*) n FROM renewal_reminders').n, 0)
  assert.deepEqual(await (await app.request('/assets/1/renewals')).json(), [record])
  run("UPDATE notes SET content='edited' WHERE id=?", record.noteId)
  assert.deepEqual(await (await send(data)).json(), record)
  for (const change of [{ newDue: 'bad' }, { noteContent: 'other' }, { requestId: 'stale' }, { amountMinor: 2 }])
    assert.equal((await clean.request('/assets/1/renewals', { method: 'POST', body: JSON.stringify({ ...data, ...change }) })).status, 409)
})
