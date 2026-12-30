import assert from 'node:assert/strict'
import childProcess, { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { gunzipSync, gzipSync } from 'node:zlib'
import { encryptText } from '../../server/secrets/crypto.js'
import { migratePg } from '../../server/db/pg/migrator.js'
import { withLocale } from '../../server/i18n.js'
import { PG_HIGH_WATER_IDENTITY_TABLES, PG_IDENTITY_TABLES } from '../../server/db/pg/verify-migration.js'
import { collectPgBackup, PG_BACKUP_TABLES, PG_SNAPSHOT_MEMBER, type PgSnapshotPayload } from '../../server/contexts/backup/infrastructure/pg-backup-collect.js'
import { createTar, readTar } from '../../server/contexts/backup/infrastructure/tar.js'
import { preparePgDrill } from '../../server/contexts/backup/infrastructure/pg-backup-restore.js'
import { withDrillCluster } from '../../tools/drill-cluster.js'
import { withTempPgCluster, withTestPgSchema } from '../helpers/pg-test-harness.mts'

const PG_BIN_DIR = process.env.PG_BIN_DIR?.trim()

function workspace(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'pinfolio-drill-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const sqlite = join(root, 'pinboard.db')
  const db = new DatabaseSync(sqlite)
  db.exec('CREATE TABLE sentinel(id INTEGER PRIMARY KEY)')
  db.close()
  const original = readFileSync(sqlite)
  const file = join(root, 'backup.tar.gz')
  function invoke(status: number, args: string[] = [], overrides: NodeJS.ProcessEnv = {}) {
    const env = { ...process.env }
    for (const key of Object.keys(env)) {
      if (/^(PG|DATABASE_URL|TEST_DATABASE_URL)/i.test(key)) delete env[key]
    }
    const result = spawnSync(process.execPath, [
      '--import', 'tsx', 'tools/restore-drill.ts', '--backup', file, ...args,
    ], {
      encoding: 'utf8', windowsHide: true, timeout: 300_000,
      env: { ...env, TEMP: root, TMP: root, TMPDIR: root, PINBOARD_DATA: root, ...overrides },
    })
    assert.equal(result.status, status, result.stderr + result.stdout)
    assert.doesNotMatch(result.stdout + result.stderr, /private-marker/)
    assert.deepEqual(readFileSync(sqlite), original)
    assert.deepEqual(readdirSync(root).filter(name => name.startsWith('pinfolio-drill-')), [])
    return JSON.parse(status === 0 ? result.stdout : result.stderr)
  }
  return { root, file, invoke }
}

test('演练拒绝外部连接和目标目录，拒绝 SQLite 包及损坏的 gzip', t => {
  const { file, invoke } = workspace(t)
  assert.equal(invoke(2, ['--target', 'private-marker']).error, 'usage')
  for (const key of ['DATABASE_URL', 'TEST_DATABASE_URL', 'PGHOST', 'PGDATA']) {
    assert.equal(invoke(2, [], { [key]: 'private-marker' }).error, 'external-target')
  }
  writeFileSync(file, 'not gzip')
  assert.equal(invoke(1, ['--dry-run']).error, 'invalid-archive-or-snapshot')
  const data = readFileSync(join(file, '..', 'pinboard.db'))
  const name = 'pinboard.db'
  const members = [{ name, size: data.length, sha256: createHash('sha256').update(data).digest('hex') }]
  writeFileSync(file, gzipSync(createTar([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify({ members })) }, { name, data },
  ])))
  assert.equal(invoke(1, ['--dry-run']).error, 'invalid-archive-or-snapshot')
})

test('演练按清单限制解压，拒绝链接、越界成员和多余尾块', async t => {
  const { file } = workspace(t)
  const name = PG_SNAPSHOT_MEMBER
  const data = Buffer.from('{}')
  const member = { name, size: data.length, sha256: createHash('sha256').update(data).digest('hex') }
  function tar(members = [member]) {
    return createTar([
      { name: 'manifest.json', data: Buffer.from(JSON.stringify({ members })) }, { name, data },
    ])
  }
  async function rejected(bytes: Buffer, reason: RegExp) {
    writeFileSync(file, gzipSync(bytes))
    const result = await preparePgDrill(file)
    assert.equal(result.ok, false)
    assert.match(result.report.errors.join(' '), reason)
  }
  for (const type of ['1', '2']) {
    const bytes = tar()
    bytes.write(type, 1024 + 156)
    assert.throws(() => readTar(bytes), /Unsupported tar member type/)
    await rejected(bytes, /Unsupported tar member type/)
  }
  const oversized = tar()
  oversized.write('77777777777\0', 1024 + 124)
  assert.throws(() => readTar(oversized), /Invalid tar member size/)
  await rejected(oversized, /成员 SHA-256 或大小校验失败：pg-snapshot\.json/)
  await withLocale('en', () => rejected(oversized, /Entry SHA-256 or size verification failed: pg-snapshot\.json/))
  await rejected(tar([member, { ...member, name: 'extra', size: 1024 ** 3 }]), /archive too large/)
  await rejected(Buffer.concat([tar(), Buffer.alloc(1024 ** 2)]), /trailing tar data/)
  await rejected(tar().subarray(0, 1537), /Truncated tar/)
})

test('端口启动失败后换端口重试，停库失败仍清理且不覆盖首个错误', async t => {
  const { root } = workspace(t)
  const originalBin = process.env.PG_BIN_DIR
  process.env.PG_BIN_DIR = root
  t.after(() => {
    if (originalBin === undefined) delete process.env.PG_BIN_DIR
    else process.env.PG_BIN_DIR = originalBin
  })
  let starts = 0
  let stops = 0
  let data = ''
  const timeouts: number[] = []
  t.mock.method(childProcess, 'spawnSync', (_exe: string, args: string[], opts: { timeout: number }) => {
    timeouts.push(opts.timeout)
    if (args.includes('--version')) return { status: 0, stdout: 'postgres (PostgreSQL) 17.9' }
    if (args.includes('start')) {
      if (++starts === 3) writeFileSync(join(data, 'postmaster.pid'), 'fixture')
      return { status: 1 }
    }
    if (args.includes('stop')) {
      stops++
      return { status: 1 }
    }
    data = args[args.indexOf('-D') + 1]
    mkdirSync(data)
    return { status: 0 }
  })
  await assert.rejects(withDrillCluster(async () => assert.fail()), /^Error: pg_ctl$/)
  assert.equal(starts, 3)
  assert.equal(stops, 1)
  assert.equal(existsSync(data), false)
  assert.ok(timeouts.every(ms => ms > 0))
})

test('PG17 临时集群演练检查归档、迁移和实际回读，成功或失败均清理', {
  skip: PG_BIN_DIR ? false : 'requires PG_BIN_DIR (PostgreSQL 17)',
}, async t => {
  const { root, file, invoke } = workspace(t)
  assert.ok(PG_BIN_DIR)
  await withTempPgCluster(config => withTestPgSchema(config, async pool => {
    await migratePg(pool)
    // 开单时触发真实入队，演练回读应只保留这一次投递。
    await pool.query(`INSERT INTO notification_channels(kind,enabled,events,target,gap,retries,timeout)
      VALUES ('webhook',1,',down,',$1,30,2,5)`, [
      encryptText(JSON.stringify({ url: 'https://example.org/private-marker' }), Buffer.alloc(32, 7)),
    ])
    await pool.query(`
      INSERT INTO agent_tokens(name,token_hash,scopes,created_at,expires_at) VALUES ('test',repeat('a',64),'notes:read',1,2);
      INSERT INTO inbox_items(title,content,source_type,content_fingerprint,space_key,created_by_kind,captured_at,updated_at) VALUES ('title','body','text','test','owner','owner',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
      UPDATE inbox_items SET tags='["fixture"]';
      SELECT setval(pg_get_serial_sequence('inbox_items','id'), 90);
      -- 使用非零发布进度，确保恢复不能直接忽略与迁移种子冲突的归档行。
      UPDATE event_publish_state SET last_seq = 54, retention_floor_seq = 32 WHERE id = 1;
      INSERT INTO agent_audit(agent_id,action,occurred_at,status,request_id) SELECT MAX(id),'search',1,200,'test' FROM agent_tokens;
      SET TIME ZONE 'Asia/Shanghai';
      SELECT setval(pg_get_serial_sequence('attachments','id'), 98, true);
      INSERT INTO assets (name, custom, created_at, updated_at)
        VALUES ('asset', '{"z":[1,2],"a":true}', now(), now());
      INSERT INTO notes (id, content, asset_id, created_at, updated_at)
        VALUES (9007199254740993, 'private-marker', 1, now(), now());
      INSERT INTO monitors (name, type, created_at, updated_at) VALUES ('probe','push',now(),now());
      INSERT INTO push_watch (monitor_id, armed_at, missing_since)
        VALUES (1, '2026-01-01 02:03:04.123456+08', now());
      INSERT INTO incidents (monitor_id, kind, opened_at, last_at) VALUES (1,'down',now(),now());
    `)
    writeFileSync(join(root, 'secret.key'), 'private-marker')
    await collectPgBackup({
      pool, dataDir: root, outputDir: root, fileName: 'backup.tar.gz', date: new Date(), instanceId: 'fixture',
    })
  }))

  const original = readFileSync(file)
  const archiveSha256 = createHash('sha256').update(original).digest('hex')
  const dry = invoke(0, ['--dry-run'])
  assert.equal(dry.archiveSha256, archiveSha256)
  assert.equal(dry.restored, false)
  assert.equal(dry.tables, PG_BACKUP_TABLES.length)
  assert.equal(dry.counts.notification_channels, 1)
  assert.equal(dry.counts.notification_deliveries, 1)
  assert.equal(dry.counts.agent_tokens, 1)
  assert.equal(dry.counts.agent_audit, 1)
  assert.equal(dry.counts.inbox_items, 1)
  assert.equal(dry.counts.event_publish_state, 1)
  assert.equal(dry.counts.notes, 1)
  assert.equal(invoke(1, [], { PG_BIN_DIR: join(root, 'missing') }).error, 'PG_BIN_DIR')
  const result = invoke(0, [], { PG_BIN_DIR })
  assert.equal(result.archiveSha256, archiveSha256)
  assert.equal(result.restored, true)
  assert.match(result.postgres, /^17\./)
  assert.deepEqual(result.migrations, ['0001_initial', '0002_push_watch', '0003_incidents', '0004_notifications', '0005_agent_access', '0006_inbox', '0007_tasks', '0008_projects_collab', '0009_events', '0010_event_webhooks_sources', '0011_relations', '0012_inbox_enrichment', '0013_automation_rules', '0014_saved_views', '0015_queue_attempts', '0016_inbox_upload_intents', '0017_note_scope', '0018_db_perf_indexes'])
  assert.equal(result.tables, 64)
  assert.equal(result.sequences, 40)
  assert.equal(result.sequences, PG_IDENTITY_TABLES.length)
  assert.equal(PG_HIGH_WATER_IDENTITY_TABLES.size, 28)
  assert.deepEqual(result.counts, dry.counts)
  assert.equal(Object.keys(result.checksums).length, PG_BACKUP_TABLES.length)
  assert.match(result.checksums.notification_channels, /^[a-f0-9]{64}$/)
  assert.match(result.checksums.notification_deliveries, /^[a-f0-9]{64}$/)
  assert.match(result.checksums.inbox_items, /^[a-f0-9]{64}$/)
  assert.match(result.checksums.notes, /^[a-f0-9]{64}$/)
  assert.deepEqual(readFileSync(file), original)

  const entries = readTar(gunzipSync(original))
  writeFileSync(file, gzipSync(createTar([...entries, entries.find(e => e.name === 'manifest.json')!])))
  assert.equal(invoke(1, ['--dry-run']).error, 'invalid-archive-or-snapshot')

  function repack(change: (snapshot: PgSnapshotPayload) => void, updateManifest = true) {
    const entries = readTar(gunzipSync(original))
    const snapshot = entries.find(e => e.name === PG_SNAPSHOT_MEMBER)!
    const data = JSON.parse(snapshot.data.toString())
    change(data)
    snapshot.data = Buffer.from(JSON.stringify(data))
    if (updateManifest) {
      const manifest = entries.find(e => e.name === 'manifest.json')!
      const meta = JSON.parse(manifest.data.toString())
      const member = meta.members.find((m: { name: string }) => m.name === snapshot.name)
      member.size = snapshot.data.length
      member.sha256 = createHash('sha256').update(snapshot.data).digest('hex')
      manifest.data = Buffer.from(JSON.stringify(meta))
    }
    writeFileSync(file, gzipSync(createTar(entries)))
  }
  function repackLegacy(version: '0005_agent_access' | '0006_inbox') {
    repack(s => {
      s.schemaMigrations = s.schemaMigrations.filter(m => m.version <= version)
      const removed = [
        'resource_relations', 'relation_receipts',
        'tasks', 'task_dependencies', 'task_activities',
        'projects', 'project_links', 'task_progress_notes', 'agent_proposals',
        'event_publish_state', 'domain_events', 'event_handlings', 'event_task_links', 'event_subscriptions', 'event_checkpoints',
        'backup_runs', 'host_alert_rules', 'host_alert_episodes', 'event_webhook_subscriptions', 'event_webhook_deliveries',
      ]
      if (version === '0005_agent_access') removed.push('inbox_items')
      for (const table of removed) {
        delete s.tables[table]
        delete s.sequences[table]
      }
      for (const row of s.tables.agent_audit) {
        delete row.task_status
        delete row.task_result_note_id
        if (version === '0005_agent_access') delete row.deduplicated
      }
      for (const row of s.tables.agent_tokens) delete row.authz_version
      for (const row of s.tables.assets) delete row.deadline_revision
    })
  }
  // 0006 逻辑包在升级后的空 schema 恢复。
  repackLegacy('0006_inbox')
  const v6 = await preparePgDrill(file)
  assert.ok(v6.ok)
  await withTempPgCluster(config => withTestPgSchema(config, async pool => {
    assert.ok((await v6.restore(pool)).ok)
    assert.equal((await pool.query('SELECT * FROM tasks')).rows.length, 0)
    assert.equal((await pool.query('SELECT * FROM inbox_items')).rows.length, 1)
    assert.deepEqual((await pool.query('SELECT * FROM event_publish_state')).rows,
      [{ id: 1, last_seq: '0', retention_floor_seq: '0' }])
    assert.deepEqual((await pool.query('SELECT scopes FROM agent_tokens')).rows, [{ scopes: 'notes:read' }])
  }))
  for (const table of ['tasks','task_activities']) {
    repack(s => { delete s.sequences[table] })
    assert.equal(invoke(1, ['--dry-run']).error, 'invalid-archive-or-snapshot')
  }
  // 合成 0005 上版归档，走实际恢复入口，旧身份不扩权。
  repackLegacy('0005_agent_access')
  const previous = await preparePgDrill(file)
  assert.ok(previous.ok)
  await withTempPgCluster(config => withTestPgSchema(config, async pool => {
    assert.ok((await previous.restore(pool)).ok)
    assert.equal((await pool.query('SELECT * FROM inbox_items')).rows.length, 0)
    assert.deepEqual((await pool.query('SELECT scopes FROM agent_tokens')).rows, [{ scopes: 'notes:read' }])
    assert.equal((await pool.query('SELECT * FROM agent_audit')).rows.length, 1)
  }))
  repack(s => { delete s.sequences.resource_relations })
  assert.equal(invoke(1, ['--dry-run']).error, 'invalid-archive-or-snapshot')
  repack(s => { delete s.tables.relation_receipts })
  assert.equal(invoke(1, ['--dry-run']).error, 'invalid-archive-or-snapshot')
  repack(s => { delete s.sequences.inbox_items })
  assert.equal(invoke(1, ['--dry-run']).error, 'invalid-archive-or-snapshot')
  repack(s => { s.tables.notes[0].content = 'changed-marker' }, false)
  assert.equal(invoke(1, ['--dry-run']).error, 'invalid-archive-or-snapshot')
  repack(s => { s.instanceId = 'another-instance' })
  assert.equal(invoke(1, ['--dry-run']).error, 'manifest-mismatch')
  repack(s => { delete s.tables.notes })
  assert.equal(invoke(1).error, 'invalid-archive-or-snapshot')
  repack(s => { delete s.sequences.attachments })
  assert.equal(invoke(1, ['--dry-run']).error, 'invalid-archive-or-snapshot')
  for (const table of ['notification_channels', 'notification_deliveries', 'agent_tokens', 'agent_audit', 'inbox_items', 'tasks', 'task_dependencies', 'task_activities'] as const) {
    repack(s => { delete s.tables[table] })
    assert.equal(invoke(1, ['--dry-run']).error, 'invalid-archive-or-snapshot')
  }
  // 0017 和 0018 的数据布局相同，演练仍须严格匹配整份迁移清单。
  repack(s => { assert.equal(s.schemaMigrations.pop()?.version, '0018_db_perf_indexes') })
  assert.equal(invoke(1, ['--dry-run']).error, 'migration-mismatch')
  assert.equal(invoke(1, [], { PG_BIN_DIR }).error, 'migration-mismatch')
  repack(s => { s.schemaMigrations[0].checksum = 'drift' })
  assert.equal(invoke(1).error, 'migration-mismatch')
  // 真正触发数据库约束错误，验证回滚、脱敏及失败清理。
  repack(s => { s.tables.notes.push(s.tables.notes[0]) })
  assert.equal(invoke(1, [], { PG_BIN_DIR }).error, 'restore-failed')
  // 省掉有默认值的列仍能成功 INSERT。只有回读内容校验能发现行数相同的偏差。
  repack(s => { delete s.tables.notes[0].content })
  assert.equal(invoke(1, [], { PG_BIN_DIR }).error, 'checksum/notes')
})
