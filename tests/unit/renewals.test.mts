import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bucketFor, checkReplay, workbench } from '../../server/contexts/assets/domain/renewals.js'
import {
  allDueTotal,
  combineUpcomingRenewals,
  isRenewalFilter,
  matchesRenewalFilter,
  next30Total,
  parseRenewalFilterParam,
  renewalFilterCount,
} from '../../shared/renewals.js'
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
  assert.ok(shouldScheduleSnapshot('POST', '/api/assets/1/renewals', 200))
  assert.ok(!shouldScheduleSnapshot('POST', '/api/assets/1/renewals', 409))
})

test('共享续费筛选、next30 边界、合并预览与 URL 解析（Issue #38）', () => {
  assert.equal(isRenewalFilter('next30'), true)
  assert.equal(isRenewalFilter('bogus'), false)
  assert.equal(matchesRenewalFilter('week', 'next30'), true)
  assert.equal(matchesRenewalFilter('month', 'next30'), true)
  assert.equal(matchesRenewalFilter('overdue', 'next30'), false)
  assert.equal(matchesRenewalFilter('invalid', 'next30'), false)
  assert.equal(parseRenewalFilterParam('?renewals=next30'), 'next30')
  assert.equal(parseRenewalFilterParam('?renewals=overdue'), 'overdue')
  assert.equal(parseRenewalFilterParam('?renewals=invalid_value'), null)
  assert.equal(parseRenewalFilterParam(''), null)

  const today = '2026-05-01'
  const day = (offset: number) => new Date(Date.parse(today) + offset * 86400000).toISOString().slice(0, 10)
  const rows = [
    { id: 1, name: 'over', currency: 'CNY', price: 10, shownAt: null, snoozeUntil: null, due: day(-2) },
    ...[1, 2, 3, 4, 5, 6, 7, 8].map(d => ({
      id: 1 + d, name: 'd' + d, currency: 'CNY', price: 10, shownAt: null, snoozeUntil: null, due: day(d),
    })),
    { id: 20, name: 'far', currency: 'CNY', price: 10, shownAt: null, snoozeUntil: null, due: day(31) },
  ]
  const week = workbench(rows, today, 'week', 5, 0)
  const month = workbench(rows, today, 'month', 5, 0)
  const next30 = workbench(rows, today, 'next30', 50, 0)
  const overdue = workbench(rows, today, 'overdue', 50, 0)

  assert.deepEqual(week.counts, { overdue: 1, week: 7, month: 1, invalid: 0 })
  assert.equal(next30Total(week.counts), 8)
  assert.equal(allDueTotal(week.counts), 9)
  assert.equal(renewalFilterCount(week.counts, 'next30'), 8)
  assert.equal(renewalFilterCount(week.counts, 'all'), 9)
  assert.equal(next30.total, 8)
  assert.equal(next30.items.length, 8)
  assert.ok(next30.items.every(i => i.bucket === 'week' || i.bucket === 'month'))
  assert.equal(overdue.total, 1)

  const combined = combineUpcomingRenewals(week, month, 5)
  assert.equal(combined.total, 8)
  assert.equal(combined.items.length, 5)
  assert.equal(combined.remaining, 3)
  assert.deepEqual(combined.items.map(i => i.name), ['d1', 'd2', 'd3', 'd4', 'd5'])
  assert.equal(combined.counts.overdue, 1)

  // 无数据边界
  const emptyWeek = workbench([], today, 'week', 5, 0)
  const emptyMonth = workbench([], today, 'month', 5, 0)
  assert.deepEqual(combineUpcomingRenewals(emptyWeek, emptyMonth, 5), {
    items: [], total: 0, remaining: 0, counts: { overdue: 0, week: 0, month: 0, invalid: 0 },
  })

  // 仅跨 7 天（week=2, month=4 → 5 条预览 + 1 条更多）
  const splitRows = [day(1), day(5), day(8), day(9), day(15), day(30)].map((due, i) => ({
    id: i + 1, name: 's' + (i + 1), currency: 'CNY', price: null, shownAt: null, snoozeUntil: null, due,
  }))
  const split = combineUpcomingRenewals(
    workbench(splitRows, today, 'week', 5, 0),
    workbench(splitRows, today, 'month', 5, 0),
    5,
  )
  assert.equal(split.total, 6)
  assert.equal(split.remaining, 1)
  assert.deepEqual(split.items.map(i => i.name), ['s1', 's2', 's3', 's4', 's5'])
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
