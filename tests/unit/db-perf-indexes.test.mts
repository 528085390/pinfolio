import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { collectPgBackup } from '../../server/contexts/backup/infrastructure/pg-backup-collect.js'
import { restorePgBackup } from '../../server/contexts/backup/infrastructure/pg-backup-restore.js'
import { loadMigrationFiles, migratePg, resolveMigrationsDir } from '../../server/db/pg/migrator.js'
import type { PgPoolHandle } from '../../server/db/pg/pool.js'
import { currentVersion, MIGRATIONS, migrate } from '../../server/migrations.js'
import { withTempPgCluster, withTestPgSchema } from '../helpers/pg-test-harness.mts'
import { localPgOnly } from './pg-availability.mts'

const oldIndex = 'idx_host_metrics_host_ts'
const expectedIndexes = {
  idx_tasks_project_id_desc: 'tasks(project_id, id DESC)',
  idx_project_links_materials: "project_links(project_id, id DESC) WHERE kind <> 'task'",
  idx_agent_audit_grant: 'agent_audit(agent_id, action, resource_id) WHERE key_hash IS NOT NULL',
  idx_automation_runs_rate: 'automation_runs(rule_id, started_at) WHERE matched = 1',
  idx_inbox_target: 'inbox_items(target_kind, target_id) WHERE target_id IS NOT NULL',
}

function checkIndexes(rows: readonly { name: string; sql: string }[]) {
  const definitions = new Map(rows.map(r => [r.name, r.sql]))
  assert.equal(definitions.has(oldIndex), false)
  for (const [name, expected] of Object.entries(expectedIndexes)) {
    // pg_indexes 会补上 schema、btree、谓词括号和文本类型转换。
    const def = definitions.get(name)?.split(' ON ')[1]
      .replace(/^[^. ]+\./, '').replace(' USING btree ', '')
      .replace('::text', '').replace(/WHERE \((.*)\)$/, 'WHERE $1').replace(/\s+/g, ' ')
    assert.equal(def, expected, name)
  }
}

const latest = "SELECT ts FROM host_metrics WHERE host = 'fixture' ORDER BY ts DESC LIMIT 1"

test('SQLite v27 → v28 保留旧快照和指标，主键支持按主机倒序取样', t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sqlite-indexes-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const db = new DatabaseSync(join(dataDir, 'upgrade.db'))
  try {
    assert.equal(migrate(db, MIGRATIONS.slice(0, 27)), 27)
    db.exec("INSERT INTO host_metrics VALUES ('fixture', 1, '{}', 'now'), ('fixture', 2, '{}', 'now')")
    assert.equal(migrate(db, MIGRATIONS, { dataDir }), 28)
    assert.equal(migrate(db, MIGRATIONS, { dataDir }), 28)
    const backups = join(dataDir, 'backups')
    const files = readdirSync(backups)
    assert.equal(files.length, 1)
    const snap = new DatabaseSync(join(backups, files[0]), { readOnly: true })
    try {
      assert.equal(currentVersion(snap), 27)
      assert.ok(snap.prepare('SELECT 1 FROM sqlite_schema WHERE name = ?').get(oldIndex))
    } finally {
      snap.close()
    }
    checkIndexes(db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'index' AND sql IS NOT NULL")
      .all() as { name: string; sql: string }[])
    assert.equal(db.prepare(latest).get()?.ts, 2)
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + latest).all()
    assert.equal(plan.length, 1)
    assert.match(String(plan[0].detail), /USING COVERING INDEX sqlite_autoindex_host_metrics_/)
  } finally {
    db.close()
  }
})

async function checkPg(pool: PgPoolHandle) {
  checkIndexes((await pool.query<{ name: string; sql: string }>(
    'SELECT indexname AS name, indexdef AS sql FROM pg_indexes WHERE schemaname = current_schema()',
  )).rows)
  const options = await pool.query<{ relname: string; reloptions: string[] }>(`
    SELECT relname, reloptions FROM pg_class WHERE relnamespace = current_schema()::regnamespace
      AND relname IN ('host_metrics', 'background_jobs', 'incident_cursor')`)
  const tables = new Map(options.rows.map(r => [r.relname, new Set(r.reloptions)]))
  assert.deepEqual(tables.get('host_metrics'), new Set([
    'autovacuum_vacuum_scale_factor=0.05', 'autovacuum_analyze_scale_factor=0.02',
  ]))
  for (const table of ['background_jobs', 'incident_cursor']) {
    assert.deepEqual(tables.get(table), new Set([
      'autovacuum_vacuum_threshold=500', 'autovacuum_analyze_threshold=1000',
    ]))
  }
  assert.equal((await pool.query(latest)).rows[0].ts, '2')
}

test('PG17 0017 → 0018 增量升级与旧包恢复到新库均应用索引、表级参数', localPgOnly, async t => {
  const root = mkdtempSync(join(tmpdir(), 'pg-indexes-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const migrationsDir = join(root, 'migrations')
  mkdirSync(migrationsDir)
  for (const file of loadMigrationFiles(resolveMigrationsDir())) {
    if (file.numericPrefix <= 17) copyFileSync(file.filePath, join(migrationsDir, basename(file.filePath)))
  }
  await withTempPgCluster(async config => {
    const backup = await withTestPgSchema(config, async pool => {
      const before = await migratePg(pool, { migrationsDir })
      assert.equal(before.applied.length, 17)
      assert.equal(before.applied.at(-1), '0017_note_scope')
      await pool.query("INSERT INTO host_metrics VALUES ('fixture', 1, '{}', now()), ('fixture', 2, '{}', now())")
      const archive = await collectPgBackup({
        pool, dataDir: root, outputDir: root, date: new Date(), instanceId: 'legacy',
      })
      const upgrade = await migratePg(pool)
      assert.deepEqual(upgrade.skipped, before.applied)
      assert.deepEqual(upgrade.applied, ['0018_db_perf_indexes'])
      const repeat = await migratePg(pool)
      assert.deepEqual(repeat.applied, [])
      assert.equal(repeat.skipped.length, 18)
      await checkPg(pool)
      return archive
    })
    const drillEnv = { ...process.env }
    for (const key of Object.keys(drillEnv)) {
      if (/^(PG|DATABASE_URL|TEST_DATABASE_URL)/i.test(key)) delete drillEnv[key]
    }
    const drill = spawnSync(process.execPath, [
      '--import', 'tsx', 'tools/restore-drill.ts', '--backup', backup.file, '--dry-run',
    ], {
      encoding: 'utf8', windowsHide: true, timeout: 60_000,
      env: { ...drillEnv, TEMP: root, TMP: root, TMPDIR: root, PINBOARD_DATA: root },
    })
    assert.equal(drill.status, 1, drill.stderr + drill.stdout)
    assert.equal(JSON.parse(drill.stderr).error, 'migration-mismatch')
    await withTestPgSchema(config, async pool => {
      const report = await restorePgBackup({ file: backup.file, pool })
      assert.equal(report.ok, true, JSON.stringify(report.errors))
      await checkPg(pool)
    })
  })
})
