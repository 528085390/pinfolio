import test from 'node:test'
import assert from 'node:assert/strict'
import { backupFileName, isWeeklySnapshot, pickExpired, csvCell, heartbeatCsv, scheduledEnabled } from '../../server/backup/core.js'
import { createTar, readTar } from '../../server/backup/tar.js'

test('备份文件名带时间戳', () => {
  const d = new Date(2026, 9, 26, 3, 0, 0)
  assert.equal(backupFileName(d), 'pinfolio-20261026-0300.tar.gz')
})

test('周日那份带 kuma 全量', () => {
  assert.equal(isWeeklySnapshot(new Date(2026, 9, 25, 3, 0, 0)), true)   // 2026-10-25 是周日
  assert.equal(isWeeklySnapshot(new Date(2026, 9, 26, 3, 0, 0)), false)
})

test('保留策略只删最旧的', () => {
  const names = ['pinfolio-20261020-0300.tar.gz', 'pinfolio-20261022-0300.tar.gz', 'pinfolio-20261021-0300.tar.gz']
  assert.deepEqual(pickExpired(names, 2), ['pinfolio-20261020-0300.tar.gz'])
  assert.deepEqual(pickExpired(names, 5), [])
  assert.deepEqual(pickExpired(names, 0), [])
})

test('保留策略不碰迁移前快照', () => {
  const names = ['pre-migrate-1-20261020-030000.db', 'pinfolio-20261022-0300.tar.gz', 'pre-migrate-2-20261021-030000.db']
  assert.deepEqual(pickExpired(names, 1), [])
})

test('PG 默认归档按 UTC 毫秒保留，混合目录按时间而非前缀排序', () => {
  const first = 'pinfolio-pg-2024-02-29T23-59-59-998Z.tar.gz'
  const next = 'pinfolio-pg-2024-02-29T23-59-59-999Z.tar.gz'
  const sqlite = backupFileName(new Date('2024-03-01T00:00:00Z'))
  assert.deepEqual(pickExpired([next, first], 1), [first])
  assert.deepEqual(pickExpired([sqlite, next, first], 1), [first, next])
  assert.deepEqual(pickExpired([first, sqlite], 2), [])
})

test('非法日期、越界时分秒和近似文件名不占保留名额', () => {
  const names = [
    'pinfolio-20230229-1200.tar.gz', 'pinfolio-20261002-2400.tar.gz',
    'pinfolio-20260101-0060.tar.gz', 'pinfolio-20261301-0000.tar.gz',
    'pinfolio-pg-2026-02-29T12-00-00-000Z.tar.gz', 'pinfolio-pg-2026-01-01T24-00-00-000Z.tar.gz',
    'pinfolio-pg-2026-01-01T00-00-60-000Z.tar.gz', 'pinfolio-pg-2026-01-01T00-00-00Z.tar.gz',
    '../pinfolio-20260101-0000.tar.gz', '.tmp-pg-1.tar.gz', 'pinfolio-20260101-0000.tar.gz.bak',
    'pinfolio-pg-2026-01-01T00-00-00-000Z.tar.gz.manifest.json', 'other.tar.gz',
    'pinfolio-20261201-0000.tar.gz',
  ]
  assert.deepEqual(pickExpired(names, 1), [])
})

test('本次发布优先保留，时间相同也不受目录顺序影响', () => {
  const pg = 'pinfolio-pg-2026-01-01T00-00-00-000Z.tar.gz'
  const local = backupFileName(new Date('2026-01-01T00:00:00Z'))
  const names = [local, pg]
  assert.deepEqual(pickExpired(names, 1, local), [pg])
  assert.deepEqual(pickExpired(names, 1, pg), [local])
  assert.deepEqual(pickExpired(names, 1), [local])
  assert.deepEqual(pickExpired([pg, local], 1), [local])
  assert.deepEqual(pickExpired(names, 1, 'pinfolio-20000101-0100.tar.gz'), [])
  for (const keep of [0, 0.9, -1, NaN, Infinity]) assert.deepEqual(pickExpired(names, keep), [])
})

test('保留数向下取整，本次包最旧时也占一份', () => {
  const current = 'pinfolio-pg-2024-01-01T00-00-00-000Z.tar.gz'
  const middle = 'pinfolio-20250101-0000.tar.gz'
  const newest = 'pinfolio-20260101-0000.tar.gz'
  const names = [newest, current, middle]
  assert.deepEqual(pickExpired(names, 1.5), [current, middle])
  assert.deepEqual(pickExpired(names, 1.5, current), [middle, newest])
  assert.deepEqual(pickExpired(names, 2, current), [middle])
})

test('CSV 单元格会转义引号与换行', () => {
  assert.equal(csvCell('a"b'), '"a""b"')
  assert.equal(csvCell('a,b'), '"a,b"')
  assert.equal(csvCell('a\nb'), '"a\nb"')
  assert.equal(csvCell(null), '')
  assert.equal(csvCell(123), '123')
})

test('心跳 CSV 有表头且每行一个心跳', () => {
  const csv = heartbeatCsv([
    { time: '2026-10-25 01:00:00', monitor_id: 1, monitor_name: '网关', status: 1, msg: 'ok', ping: 12 },
    { time: '2026-10-25 01:01:00', monitor_id: 2, monitor_name: '带,逗号', status: 0, msg: 'down "x"', ping: null },
  ])
  const lines = csv.trim().split('\n')
  assert.equal(lines.length, 3)
  assert.equal(lines[0], 'time,monitor_id,monitor_name,status,msg,ping')
  assert.ok(lines[1].includes('网关'))
  assert.ok(lines[2].includes('"带,逗号"'))
  assert.ok(lines[2].includes('"down ""x"""'))
})

test('BACKUP=0 关掉定时任务，其它值照开', () => {
  const saved = process.env.BACKUP
  try {
    for (const v of ['0', 'off', 'false', 'NO', ' 0 ']) {
      process.env.BACKUP = v
      assert.equal(scheduledEnabled(), false, 'BACKUP=' + v + ' 应关闭')
    }
    for (const v of [undefined, '', '1', 'yes']) {
      if (v === undefined) delete process.env.BACKUP
      else process.env.BACKUP = v
      assert.equal(scheduledEnabled(), true, 'BACKUP=' + String(v) + ' 应开启')
    }
  } finally {
    if (saved === undefined) delete process.env.BACKUP
    else process.env.BACKUP = saved
  }
})

test('tar 写进去能原样读出来', () => {
  const entries = [
    { name: 'a.txt', data: Buffer.from('hello') },
    { name: 'dir/b.bin', data: Buffer.from([1, 2, 3]) },
  ]
  const tar = createTar(entries)
  const back = readTar(tar)
  assert.deepEqual(back.map((e) => e.name), ['a.txt', 'dir/b.bin'])
  assert.equal(back[0].data.toString(), 'hello')
  assert.deepEqual([...back[1].data], [1, 2, 3])
})
