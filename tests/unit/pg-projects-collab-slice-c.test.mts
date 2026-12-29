import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sliceCContract } from './projects-collab-contract.mts'
import { localPgOnly } from './pg-availability.mts'

test('PG17 projects/collab contract and independent schema restore', localPgOnly, async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'proj-pg-c-'))
  process.env.PINBOARD_DATA = dataDir
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const { createPgAppContainer } = await import('../../server/bootstrap/pg-container.js')
  const { createPgHonoApp } = await import('../../server/bootstrap/pg-app.js')
  const { withTempPgCluster, withTestPgSchema } = await import('../helpers/pg-test-harness.mts')
  const { collectPgBackup } = await import('../../server/contexts/backup/infrastructure/pg-backup-collect.js')
  const { restorePgBackup } = await import('../../server/contexts/backup/infrastructure/pg-backup-restore.js')
  const { PG_IDENTITY_TABLES } = await import('../../server/db/pg/verify-migration.js')

  await withTempPgCluster(config => withTestPgSchema(config, async pool => {
    const opts = { dataDir, testMode: true, ownsPool: false }
    const container = await createPgAppContainer({ pool, ...opts })
    try {
      const { legacy, p1 } = await sliceCContract(createPgHonoApp(container), async q => (await pool.query(q)).rows, { pg: true })
      const archive = await collectPgBackup({ pool, dataDir, outputDir: dataDir, date: new Date(), instanceId: 'test-c' })
      await withTestPgSchema(config, async dest => {
        const report = await restorePgBackup({ pool: dest, file: archive.file })
        assert.ok(report.ok, JSON.stringify(report.errors))
        assert.equal(report.sequencesCalibrated.length, PG_IDENTITY_TABLES.length)
        for (const table of ['resource_relations', 'relation_receipts', 'projects', 'project_links', 'task_progress_notes', 'agent_proposals', 'agent_tokens', 'agent_audit']) {
          const query = 'SELECT * FROM ' + table + ' ORDER BY 1,2'
          assert.deepEqual((await dest.query(query)).rows, (await pool.query(query)).rows)
        }
        // Verify restored permissions did NOT widen
        const copy = await createPgAppContainer({ pool: dest, ...opts })
        try {
          const app = createPgHonoApp(copy)
          const res = await app.request(`/api/agent/projects/${p1.id}`, {
            headers: { Authorization: 'Bearer ' + legacy.token },
          })
          assert.equal(res.status, 403)
        } finally { await copy.close() }
      })
    } finally { await container.close() }
  }))
})

test('P1-2: SQLite v18 deleted tail rows preserve sequence high-water marks on PG migration', localPgOnly, async t => {
  const { DatabaseSync } = await import('node:sqlite')
  const { migrate, MIGRATIONS } = await import('../../server/migrations.js')
  const { migrateSqliteToPg } = await import('../../server/db/pg/migrate-from-sqlite.js')
  const { withTempPgCluster, withTestPgSchema } = await import('../helpers/pg-test-harness.mts')

  const dataDir = mkdtempSync(join(tmpdir(), 'proj-mig-v18-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const sqlitePath = join(dataDir, 'pinboard.db')
  const sqlite = new DatabaseSync(sqlitePath)
  migrate(sqlite, MIGRATIONS)
  const now = new Date().toISOString()
  sqlite.exec(`
    INSERT INTO tasks(id,title,created_by_kind,created_by_id,created_at,updated_at) VALUES (50,'t','owner','owner','${now}','${now}');
    INSERT INTO projects(id,name,created_at,updated_at) VALUES (80,'deleted-proj','${now}','${now}');
    INSERT INTO project_links(id,project_id,kind,resource_id,created_at) VALUES (90,80,'task','50','${now}');
    INSERT INTO task_progress_notes(id,task_id,actor_kind,actor_id,actor_name,body,task_version,request_id,created_at) VALUES (100,50,'owner','owner','owner','deleted-note',1,'r','${now}');
    INSERT INTO agent_proposals(id,actor_kind,actor_id,actor_name,action_type,risk_level,summary,created_at,updated_at) VALUES (110,'owner','owner','owner','advisory','low','deleted-prop','${now}','${now}');
    UPDATE sqlite_sequence SET seq=80 WHERE name='projects';
    UPDATE sqlite_sequence SET seq=90 WHERE name='project_links';
    UPDATE sqlite_sequence SET seq=100 WHERE name='task_progress_notes';
    UPDATE sqlite_sequence SET seq=110 WHERE name='agent_proposals';
    DELETE FROM project_links;
    DELETE FROM projects;
    DELETE FROM task_progress_notes;
    DELETE FROM agent_proposals;
  `)
  sqlite.close()

  await withTempPgCluster(config => withTestPgSchema(config, async pool => {
    const res = await migrateSqliteToPg({ sqlitePath, dataDir, pool })
    assert.ok(res.sequencesCalibrated.includes('projects'))
    const p = await pool.query<{ id: string }>("INSERT INTO projects(name,created_at,updated_at) VALUES ('new',NOW(),NOW()) RETURNING id")
    assert.ok(Number(p.rows[0].id) > 80, `expected projects.id > 80, got ${p.rows[0].id}`)
    const pl = await pool.query<{ id: string }>("INSERT INTO project_links(project_id,kind,resource_id,created_at) VALUES ($1,'task','50',NOW()) RETURNING id", [p.rows[0].id])
    assert.ok(Number(pl.rows[0].id) > 90, `expected project_links.id > 90, got ${pl.rows[0].id}`)
    const tn = await pool.query<{ id: string }>("INSERT INTO task_progress_notes(task_id,actor_kind,actor_id,actor_name,body,task_version,request_id,created_at) VALUES (50,'owner','owner','owner','new',2,'r2',NOW()) RETURNING id")
    assert.ok(Number(tn.rows[0].id) > 100, `expected task_progress_notes.id > 100, got ${tn.rows[0].id}`)
    const ap = await pool.query<{ id: string }>("INSERT INTO agent_proposals(actor_kind,actor_id,actor_name,action_type,risk_level,summary,created_at,updated_at) VALUES ('owner','owner','owner','advisory','low','new',NOW(),NOW()) RETURNING id")
    assert.ok(Number(ap.rows[0].id) > 110, `expected agent_proposals.id > 110, got ${ap.rows[0].id}`)
  }))
})
