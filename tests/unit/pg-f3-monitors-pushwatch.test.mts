import assert from 'node:assert/strict'
import test from 'node:test'
import { withTempPgCluster, withTestPgSchema } from '../helpers/pg-test-harness.mts'
import { migratePg, PgUnitOfWork } from '../../server/db/pg/index.js'
import { exportPgSnapshot } from '../../server/contexts/backup/infrastructure/pg-backup-collect.js'
import { PgMailRepo } from '../../server/contexts/mail/infrastructure/pg-mail-repo.js'

test('PG 邮件清除 NUL，四张大表按完整主键跨页导出', async () => {
  await withTempPgCluster(config => withTestPgSchema(config, async pool => {
    await migratePg(pool)
    const db = new PgUnitOfWork(pool)
    const repo = new PgMailRepo(db, db)
    await db.query(`INSERT INTO mail_accounts(host,username,created_at,updated_at)
      VALUES ('localhost','test',now(),now())`)
    const dirty = 'a\0中\0b'
    const from = { name: dirty, address: dirty }
    const common = { accountId: 1, folder: 'INBOX', uid: 1, subject: dirty, from, to: [from], date: null }
    await repo.insertRows(1, 'INBOX', [{ ...common, snippet: dirty, unread: true, flagged: false, size: 0 }])
    await repo.putBody({ ...common, cc: [], messageId: dirty, text: dirty, html: dirty, attachments: [] })
    const row = (await repo.pageRows([1], 'INBOX', 0, 1)).items[0]
    const body = await repo.getBody(1, 'INBOX', 1)
    for (const value of [row.subject, row.from?.address, row.to[0].name, row.snippet,
      body?.text, body?.html, body?.messageId, body?.from?.name]) assert.equal(value, 'a中b')

    await db.query(`INSERT INTO monitors(name,type,created_at,updated_at) VALUES ('test','push',now(),now())`)
    await db.query(`INSERT INTO heartbeats(monitor_id,status,time)
      SELECT 1,1,now() FROM generate_series(1,2001)`)
    await db.query(`INSERT INTO host_metrics(host,ts,data,received_at)
      SELECT 'h'||(i/777),9007199254740992+i,'{}',now() FROM generate_series(1,2001) i`)
    for (const [table, at] of [['mail_messages','synced_at'], ['mail_bodies','fetched_at']]) {
      await db.query(`INSERT INTO ${table}(account_id,folder,uid,${at})
        SELECT 1,'f'||(i/777),i,now() FROM generate_series(1,2001) i`)
    }
    const { tables } = await exportPgSnapshot(pool, new Date(), 'test')
    for (const [table, keys] of Object.entries({
      heartbeats: 'id', host_metrics: 'host,ts', mail_messages: 'account_id,folder,uid', mail_bodies: 'account_id,folder,uid',
    })) {
      const expected = await db.query(`SELECT ${keys} FROM ${table} ORDER BY ${keys}`)
      assert.deepEqual(tables[table].map(r => Object.fromEntries(keys.split(',').map(k => [k, r[k]]))), expected.rows)
    }
  }))
})
