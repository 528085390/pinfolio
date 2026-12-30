import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { migrate } from '../../server/migrations.js'
import { migratePg, PgUnitOfWork } from '../../server/db/pg/index.js'
import { migrateSqliteToPg } from '../../server/db/pg/migrate-from-sqlite.js'
import { PG_IDENTITY_TABLES } from '../../server/db/pg/verify-migration.js'
import { collectPgBackup } from '../../server/contexts/backup/infrastructure/pg-backup-collect.js'
import { restorePgBackup } from '../../server/contexts/backup/infrastructure/pg-backup-restore.js'
import { pgSavedViews } from '../../server/contexts/saved-views/infrastructure/saved-views-store.js'
import { pgViewQueryPort } from '../../server/contexts/saved-views/infrastructure/view-query-port.js'
import { withTempPgCluster, withTestPgSchema } from '../helpers/pg-test-harness.mts'
import { runSavedViewsContractSuite } from './saved-views-contract.mts'

const localPgOnly = { skip: !process.env.PG_BIN_DIR || !existsSync(join(process.env.PG_BIN_DIR, process.platform === 'win32' ? 'initdb.exe' : 'initdb')) }

test('PG17 0014_saved_views 契约、高水位迁移与备份恢复', localPgOnly, async () => {
  await withTempPgCluster(async (config) => {
    await withTestPgSchema(config, async (pool) => {
      const migrated = await migratePg(pool)
      assert.ok(migrated.applied.includes('0014_saved_views'))
      const uow = new PgUnitOfWork(pool)

      const proj1 = Number((await pool.query<{ id: string }>("INSERT INTO projects(name, description, created_at, updated_at) VALUES ('Holiday', '', NOW(), NOW()) RETURNING id")).rows[0]!.id)
      const proj2 = Number((await pool.query<{ id: string }>("INSERT INTO projects(name, description, archived, created_at, updated_at) VALUES ('Old', '', TRUE, NOW(), NOW()) RETURNING id")).rows[0]!.id)
      const tag1 = Number((await pool.query<{ id: string }>("INSERT INTO tags(name, color) VALUES ('sv-dev', '#3b82f6') RETURNING id")).rows[0]!.id)
      const tag2 = Number((await pool.query<{ id: string }>("INSERT INTO tags(name, color) VALUES ('sv-other', '#64748b') RETURNING id")).rows[0]!.id)

      await runSavedViewsContractSuite({
        store: pgSavedViews(uow),
        queryPort: pgViewQueryPort(uow),
        seed: {
          projectId: proj1,
          archivedProjectId: proj2,
          tagId: tag1,
          secondTagId: tag2,
          async deleteNote(id) { await pool.query('DELETE FROM notes WHERE id=$1', [id]) },
          async changeTask(id, priority, status) {
            await pool.query("UPDATE tasks SET priority=$1, status=$2, updated_at='2099-01-01T00:00:00.000Z' WHERE id=$3", [priority, status, id])
          },
          async deleteTag(id) { await pool.query('DELETE FROM tags WHERE id=$1', [id]) },
          async deleteProject(id) { await pool.query('DELETE FROM projects WHERE id=$1', [id]) },
          async archiveProject(id) { await pool.query("UPDATE projects SET archived=TRUE, archived_at=NOW() WHERE id=$1", [id]) },
          async createTask(t) {
            return Number((await pool.query<{ id: string }>(
              `INSERT INTO tasks(title, description, status, priority, due_date, due_at, project_id, assignee_kind, assignee_id, assignee_name, created_by_kind, created_by_id, created_by_name, created_at, updated_at)
               VALUES ($1,$2,$3,$4,$5,$6,$7,'owner','owner','owner','owner','owner','owner',NOW(),NOW()) RETURNING id`,
              [t.title, t.description ?? '', t.status ?? 'todo', t.priority ?? 'normal', t.dueDate ?? null, t.dueAt ?? null, t.projectId ?? null],
            )).rows[0]!.id)
          },
          async createNote(n) {
            const id = Number((await pool.query<{ id: string }>(
              'INSERT INTO notes(content, pinned, done, archived, created_at, updated_at) VALUES ($1,$2,$3,$4,NOW(),NOW()) RETURNING id',
              [n.content, !!n.pinned, !!n.done, !!n.archived],
            )).rows[0]!.id)
            for (const tid of n.tagIds ?? []) {
              await pool.query('INSERT INTO note_tags(note_id, tag_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [id, tid])
            }
            return id
          },
          async createInbox(i) {
            return Number((await pool.query<{ id: string }>(
              `INSERT INTO inbox_items(title, content, source_type, content_fingerprint, priority, tags, status, space_key, created_by_kind, created_by_id, created_by_name, captured_at, updated_at)
               VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,'owner','owner','owner','owner',$8,$8) RETURNING id`,
              [i.title, i.content, i.sourceType ?? 'text', `fp-${Math.random()}`, i.priority ?? 'normal', JSON.stringify(i.tags ?? []), i.status ?? 'pending', i.capturedAt],
            )).rows[0]!.id)
          },
          async createAsset(a) {
            const id = Number((await pool.query<{ id: string }>(
              'INSERT INTO assets(name, kind, status, expires_at, created_at, updated_at) VALUES ($1,$2,$3,$4,NOW(),NOW()) RETURNING id',
              [a.name, a.kind ?? 'domain', a.status ?? 'active', a.expiresAt ?? null],
            )).rows[0]!.id)
            for (const tid of a.tagIds ?? []) {
              await pool.query('INSERT INTO asset_tags(asset_id, tag_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [id, tid])
            }
            return id
          },
          async createMonitor(m) {
            const id = Number((await pool.query<{ id: string }>(
              'INSERT INTO monitors(name, type, group_name, active, created_at, updated_at) VALUES ($1,$2,$3,$4,NOW(),NOW()) RETURNING id',
              [m.name, m.type ?? 'http', m.group ?? '', m.active !== false],
            )).rows[0]!.id)
            if (m.lastStatus !== undefined && m.lastStatus !== null) {
              await pool.query("INSERT INTO heartbeats(monitor_id, status, ping, msg, time) VALUES ($1,$2,42,'ok','2026-12-27T15:00:00.000Z')", [id, m.lastStatus])
            }
            if (m.missing || m.waitingFirst) {
              await pool.query(
                'INSERT INTO push_watch(monitor_id, grace_s, armed_at, last_received_at, missing_since) VALUES ($1,60,$2,$3,$4)',
                [id, '2026-12-27T14:00:00.000Z', m.waitingFirst ? null : '2026-12-27T14:30:00.000Z', m.missing ? '2026-12-27T15:00:00.000Z' : null],
              )
            }
            return id
          },
          async recordHeartbeat(b) {
            await pool.query("INSERT INTO heartbeats(monitor_id, status, ping, msg, time) VALUES ($1,$2,$3,'beat',$4)", [b.monitorId, b.status, b.ping, b.time])
          },
        },
      })

      // 核验 PG17 监控视图查询计划：使用单次 LEFT JOIN LATERAL 命中复合索引，无重复 SubPlan
      const monId = Number((await pool.query<{ id: string }>("SELECT id FROM monitors ORDER BY id ASC LIMIT 1")).rows[0]!.id)
      await pool.query(
        `INSERT INTO heartbeats(monitor_id, status, ping, msg, time)
         SELECT $1, 1, 10, 'bulk-' || g, NOW() - (g || ' minutes')::interval
         FROM generate_series(1, 1500) AS g`,
        [monId],
      )
      await pool.query('ANALYZE heartbeats')
      const capturedPgMonitorSql: Array<{ sql: string; args: readonly unknown[] }> = []
      const spyPgPort = pgViewQueryPort({
        query: (sql: string, params?: readonly unknown[]) => {
          if (sql.includes('FROM monitors m')) capturedPgMonitorSql.push({ sql, args: params ?? [] })
          return uow.query(sql, params)
        },
      })
      await spyPgPort.executeQuery({
        resourceKind: 'monitor',
        filter: { states: ['down', 'missing', 'up', 'pending', 'unknown'] },
        sort: 'status_severity',
        limit: 20,
        now: new Date('2026-12-27T15:59:59.000Z'),
        timeZone: 'Asia/Shanghai',
      })
      assert.ok(capturedPgMonitorSql.length >= 1)
      for (const q of capturedPgMonitorSql) {
        const planRes = await pool.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${q.sql}`, q.args as unknown[])
        const planText = planRes.rows.map((r) => r['QUERY PLAN']).join('\n')
        assert.match(planText, /idx_heartbeats_monitor_time_id/, `PG17 监控视图应命中复合索引，实际:\n${planText}`)
        assert.match(planText, /\bLimit\b/, `PG17 监控视图应 LIMIT 1 早停，实际:\n${planText}`)
        assert.doesNotMatch(planText, /\bSubPlan\b/, `PG17 监控视图不应产生重复 SubPlan，实际:\n${planText}`)
      }
      await pool.query("DELETE FROM heartbeats WHERE msg LIKE 'bulk-%'")

      // 备份与恢复闭环
      const dir = mkdtempSync(join(tmpdir(), 'pinfolio-pg-sv-bak-'))
      try {
        const bak = await collectPgBackup({ pool, dataDir: dir, outputDir: dir, instanceId: 'sv-test', date: new Date() })
        await withTestPgSchema(config, async (restorePool) => {
          const rst = await restorePgBackup({ file: bak.file, pool: restorePool, truncateTarget: true })
          assert.equal(rst.sequencesCalibrated.length, PG_IDENTITY_TABLES.length)
          assert.ok(rst.sequencesCalibrated.includes('saved_views'))
          assert.ok(rst.sequencesCalibrated.includes('dashboard_widgets'))
        })
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    // SQLite v24 删除尾行迁入 PG17 保留 saved_views / dashboard_widgets 序列高水位
    const dataDir = mkdtempSync(join(tmpdir(), 'sv-mig-v24-'))
    try {
      const sqlitePath = join(dataDir, 'pinboard.db')
      const db = new DatabaseSync(sqlitePath)
      db.exec('PRAGMA foreign_keys = ON')
      migrate(db)
      db.prepare("INSERT INTO saved_views(id, name, resource_kind, filter_json, sort_key, created_at, updated_at) VALUES (95, 'kept', 'task', '{}', 'queue', '2026-12-28T00:00:00Z', '2026-12-28T00:00:00Z')").run()
      db.prepare("INSERT INTO saved_views(id, name, resource_kind, filter_json, sort_key, created_at, updated_at) VALUES (99, 'deleted', 'task', '{}', 'queue', '2026-12-28T00:00:00Z', '2026-12-28T00:00:00Z')").run()
      db.prepare("INSERT INTO dashboard_widgets(id, view_id, layout_order, presentation, item_limit, created_at, updated_at) VALUES (77, 99, 0, 'list', 5, '2026-12-28T00:00:00Z', '2026-12-28T00:00:00Z')").run()
      db.prepare('DELETE FROM saved_views WHERE id=99').run()
      assert.equal(Number((db.prepare('SELECT COUNT(*) AS n FROM dashboard_widgets WHERE id=77').get() as { n: number }).n), 0)
      db.close()

      await withTestPgSchema(config, async (pool) => {
        const res = await migrateSqliteToPg({ sqlitePath, dataDir, pool, truncateTarget: true })
        assert.ok(res.sequencesCalibrated.includes('saved_views'))
        assert.ok(res.sequencesCalibrated.includes('dashboard_widgets'))
        const nextView = Number((await pool.query<{ id: string }>("INSERT INTO saved_views(name, resource_kind, filter_json, sort_key, created_at, updated_at) VALUES ('after','task','{}'::jsonb,'queue',NOW(),NOW()) RETURNING id")).rows[0]!.id)
        assert.ok(nextView > 99)
        const nextWidget = Number((await pool.query<{ id: string }>("INSERT INTO dashboard_widgets(view_id, layout_order, presentation, item_limit, created_at, updated_at) VALUES (95, 0, 'list', 5, NOW(), NOW()) RETURNING id")).rows[0]!.id)
        assert.ok(nextWidget > 77)
      })
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
