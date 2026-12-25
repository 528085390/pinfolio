import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'

test('archiveHeartbeats：D 03:00 半天归档在 D+1 03:00 被 overwrite:true 原子补全为完整自然日', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pinfolio-hb-overwrite-'))
  process.env.PINBOARD_DATA = dir
  let dbRef: { close: () => void } | null = null
  try {
    const { db } = await import('../../server/db.js')
    dbRef = db
    const { initMonitorTables } = await import('../../server/monitor/store.js')
    const { archiveHeartbeats, AUDIT_DIR } = await import('../../server/backup/local.js')
    const { dayStamp } = await import('../../server/backup/core.js')
    const { runBackup } = await import('../../server/backup/run.js')

    initMonitorTables(db)
    const monitorId = 1
    const createdAt = new Date(2026, 11, 20, 0, 0, 0).toISOString()
    db.prepare(
      'INSERT INTO monitors (id, name, type, url, active, interval, timeout, maxretries, outbound_mode, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 60, 5, 0, ?, ?, ?)',
    ).run(monitorId, 'b6-test', 'http', 'http://127.0.0.1:9', 'direct', createdAt, createdAt)

    const dayD = new Date(2026, 11, 20, 3, 0, 0)
    const dayDPlus1 = new Date(2026, 11, 21, 3, 0, 0)
    const tEarly = new Date(2026, 11, 20, 1, 30, 0).toISOString()
    const tNoon = new Date(2026, 11, 20, 12, 0, 0).toISOString()

    // D 03:00：只写入凌晨 01:30 的心跳并归档
    db.prepare('INSERT INTO heartbeats (monitor_id, status, ping, msg, time) VALUES (?, ?, ?, ?, ?)').run(
      monitorId,
      1,
      20,
      'early-beat',
      tEarly,
    )
    const firstFile = archiveHeartbeats(dayD)
    assert.ok(firstFile)
    const firstCsv = gunzipSync(readFileSync(firstFile)).toString('utf8')
    assert.match(firstCsv, /early-beat/)
    assert.doesNotMatch(firstCsv, /noon-beat/)

    // 随后插入 D 12:00 心跳
    db.prepare('INSERT INTO heartbeats (monitor_id, status, ping, msg, time) VALUES (?, ?, ?, ?, ?)').run(
      monitorId,
      1,
      35,
      'noon-beat',
      tNoon,
    )

    // 默认不传 overwrite 时仍保持旧行为跳过覆盖
    archiveHeartbeats(dayD)
    const skippedCsv = gunzipSync(readFileSync(firstFile)).toString('utf8')
    assert.doesNotMatch(skippedCsv, /noon-beat/)

    // D+1 03:00：通过 runBackup 触发对 prevDay (D) 的完整自然日原子覆盖归档
    await runBackup(db, { only: 'local', date: dayDPlus1 })

    const target = join(AUDIT_DIR, 'heartbeats-' + dayStamp(dayD) + '.csv.gz')
    const fullCsv = gunzipSync(readFileSync(target)).toString('utf8')
    assert.match(fullCsv, /early-beat/)
    assert.match(fullCsv, /noon-beat/)

    // 若当天心跳已被清空，overwrite: true 返回 null 且不清空/删除已有归档
    db.prepare('DELETE FROM heartbeats').run()
    assert.equal(archiveHeartbeats(dayD, { overwrite: true }), null)
    const preservedCsv = gunzipSync(readFileSync(target)).toString('utf8')
    assert.match(preservedCsv, /noon-beat/)

    // 确认没有遗留临时文件
    const tmpFiles = readdirSync(AUDIT_DIR).filter((f) => f.startsWith('.tmp-hb-'))
    assert.deepEqual(tmpFiles, [])
  } finally {
    try { dbRef?.close() } catch { /* ignore */ }
    delete process.env.PINBOARD_DATA
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* Windows temp cleanup */ }
  }
})
