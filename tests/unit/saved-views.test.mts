import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import { MIGRATIONS, migrate } from '../../server/migrations.js'
import { sqliteSavedViews } from '../../server/contexts/saved-views/infrastructure/saved-views-store.js'
import { sqliteViewQueryPort } from '../../server/contexts/saved-views/infrastructure/view-query-port.js'
import { SavedViewsService } from '../../server/contexts/saved-views/application/saved-views.js'
import { createDashboardLayoutRoute, createSavedViewsRoute } from '../../server/contexts/saved-views/interfaces/http/saved-views-route.js'
import { runSavedViewsContractSuite } from './saved-views-contract.mts'

function execSqlite(db: DatabaseSync) {
  return (sql: string, args: Array<string | number | boolean | null>) =>
    db.prepare(sql).all(...args.map((v) => (typeof v === 'boolean' ? Number(v) : v))) as Record<string, unknown>[]
}

function txSqlite(db: DatabaseSync) {
  return <T,>(fn: () => T): T => {
    db.exec('BEGIN IMMEDIATE')
    try {
      const res = fn()
      db.exec('COMMIT')
      return res
    } catch (e) {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
      throw e
    }
  }
}

test('SQLite v22 -> v24 迁移保留原有表数据并满足 saved-views 全量契约', async () => {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON')
  // 先迁移到 v22，写入历史便签
  migrate(db, MIGRATIONS.filter((m) => m.version <= 22))
  assert.equal(Number((db.prepare('PRAGMA user_version').get() as any).user_version), 22)
  db.prepare("INSERT INTO notes(content, created_at, updated_at) VALUES ('legacy v22 note', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z')").run()

  // 再升级到最新迁移版本
  const upgraded = migrate(db, MIGRATIONS)
  assert.equal(upgraded, 28)
  assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM notes WHERE content = 'legacy v22 note'").get() as any).n), 1)

  const proj1 = Number(db.prepare("INSERT INTO projects(name, description, created_at, updated_at) VALUES ('Holiday', '', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z')").run().lastInsertRowid)
  const proj2 = Number(db.prepare("INSERT INTO projects(name, description, archived, created_at, updated_at) VALUES ('Old', '', 1, '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z')").run().lastInsertRowid)
  const tag1 = Number(db.prepare("INSERT INTO tags(name, color) VALUES ('sv-dev', '#3b82f6')").run().lastInsertRowid)
  const tag2 = Number(db.prepare("INSERT INTO tags(name, color) VALUES ('sv-other', '#64748b')").run().lastInsertRowid)

  const exec = execSqlite(db)
  await runSavedViewsContractSuite({
    store: sqliteSavedViews(exec, txSqlite(db)),
    queryPort: sqliteViewQueryPort(exec),
    seed: {
      projectId: proj1,
      archivedProjectId: proj2,
      tagId: tag1,
      secondTagId: tag2,
      async deleteNote(id) { db.prepare('DELETE FROM notes WHERE id=?').run(id) },
      async changeTask(id, priority, status) {
        db.prepare("UPDATE tasks SET priority=?, status=?, updated_at='2099-01-01T00:00:00.000Z' WHERE id=?").run(priority, status, id)
      },
      async deleteTag(id) { db.prepare('DELETE FROM tags WHERE id=?').run(id) },
      async deleteProject(id) { db.prepare('DELETE FROM projects WHERE id=?').run(id) },
      async archiveProject(id) { db.prepare("UPDATE projects SET archived=1, archived_at='2026-12-27T16:00:00.000Z' WHERE id=?").run(id) },
      async createTask(t) {
        return Number(db.prepare(
          `INSERT INTO tasks(title, description, status, priority, due_date, due_at, project_id, assignee_kind, assignee_id, assignee_name, created_by_kind, created_by_id, created_by_name, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'owner', 'owner', 'owner', 'owner', 'owner', 'owner', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z')`,
        ).run(t.title, t.description ?? '', t.status ?? 'todo', t.priority ?? 'normal', t.dueDate ?? null, t.dueAt ?? null, t.projectId ?? null).lastInsertRowid)
      },
      async createNote(n) {
        const id = Number(db.prepare(
          "INSERT INTO notes(content, pinned, done, archived, created_at, updated_at) VALUES (?, ?, ?, ?, '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z')",
        ).run(n.content, n.pinned ? 1 : 0, n.done ? 1 : 0, n.archived ? 1 : 0).lastInsertRowid)
        for (const tid of n.tagIds ?? []) {
          db.prepare('INSERT OR IGNORE INTO note_tags(note_id, tag_id) VALUES (?, ?)').run(id, tid)
        }
        return id
      },
      async createInbox(i) {
        return Number(db.prepare(
          `INSERT INTO inbox_items(title, content, source_type, content_fingerprint, priority, tags, status, space_key, created_by_kind, created_by_id, created_by_name, captured_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'owner', 'owner', 'owner', 'owner', ?, ?)`,
        ).run(i.title, i.content, i.sourceType ?? 'text', `fp-${Math.random()}`, i.priority ?? 'normal', JSON.stringify(i.tags ?? []), i.status ?? 'pending', i.capturedAt, i.capturedAt).lastInsertRowid)
      },
      async createAsset(a) {
        const id = Number(db.prepare(
          "INSERT INTO assets(name, kind, status, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z')",
        ).run(a.name, a.kind ?? 'domain', a.status ?? 'active', a.expiresAt ?? null).lastInsertRowid)
        for (const tid of a.tagIds ?? []) {
          db.prepare('INSERT OR IGNORE INTO asset_tags(asset_id, tag_id) VALUES (?, ?)').run(id, tid)
        }
        return id
      },
      async createMonitor(m) {
        const id = Number(db.prepare(
          "INSERT INTO monitors(name, type, group_name, active, created_at, updated_at) VALUES (?, ?, ?, ?, '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z')",
        ).run(m.name, m.type ?? 'http', m.group ?? '', m.active === false ? 0 : 1).lastInsertRowid)
        if (m.lastStatus !== undefined && m.lastStatus !== null) {
          db.prepare("INSERT INTO heartbeats(monitor_id, status, ping, msg, time) VALUES (?, ?, 42, 'ok', '2026-12-27T15:00:00.000Z')").run(id, m.lastStatus)
        }
        if (m.missing || m.waitingFirst) {
          db.prepare(
            'INSERT INTO push_watch(monitor_id, grace_s, armed_at, last_received_at, missing_since) VALUES (?, 60, ?, ?, ?)',
          ).run(id, '2026-12-27T14:00:00.000Z', m.waitingFirst ? null : '2026-12-27T14:30:00.000Z', m.missing ? '2026-12-27T15:00:00.000Z' : null)
        }
        return id
      },
      async recordHeartbeat(b) {
        db.prepare("INSERT INTO heartbeats(monitor_id, status, ping, msg, time) VALUES (?, ?, ?, 'beat', ?)").run(b.monitorId, b.status, b.ping, b.time)
      },
    },
  })

  // 核验 SQLite 监控视图查询计划：只定位一次最新心跳并按主键 LEFT JOIN（而非多次相关子查询）
  const capturedMonitorSql: Array<{ sql: string; args: Array<string | number | boolean | null> }> = []
  const spyPort = sqliteViewQueryPort((sql, args) => {
    if (sql.includes('FROM monitors m')) capturedMonitorSql.push({ sql, args })
    return exec(sql, args)
  })
  await spyPort.executeQuery({
    resourceKind: 'monitor',
    filter: { states: ['down', 'missing', 'up', 'pending', 'unknown'] },
    sort: 'status_severity',
    limit: 20,
    now: new Date('2026-12-27T15:59:59.000Z'),
    timeZone: 'Asia/Shanghai',
  })
  assert.ok(capturedMonitorSql.length >= 1)
  for (const { sql, args } of capturedMonitorSql) {
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args.map((v) => (typeof v === 'boolean' ? Number(v) : v))) as Array<{ detail: string }>
    const details = plan.map((p) => p.detail)
    const subqueryCount = details.filter((d) => /CORRELATED SCALAR SUBQUERY/.test(d)).length
    assert.equal(subqueryCount, 1, `SQLite 监控视图只应执行 1 次最新心跳子查询，实际:\n${details.join('\n')}`)
    const text = details.join(' | ')
    assert.match(text, /idx_heartbeats_monitor_time/)
    assert.match(text, /SEARCH lh USING INTEGER PRIMARY KEY/)
  }

  db.close()
})

test('HTTP /api/views 与 /api/dashboard/layout 仅限 owner Cookie，拒绝未登录/Bearer/Agent/未知字段', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pinfolio-sv-http-'))
  try {
    const prev = process.env.PINBOARD_DATA
    process.env.PINBOARD_DATA = dir
    const db = new DatabaseSync(':memory:')
    db.exec('PRAGMA foreign_keys = ON')
    migrate(db, MIGRATIONS)
    const exec = execSqlite(db)
    const svc = new SavedViewsService(sqliteSavedViews(exec, txSqlite(db)), sqliteViewQueryPort(exec))
    // 冻结时钟验证 task.assignee 与 inbox.space 统一按注入 now 判断 Agent 过期并产生 warning
    const agId = Number(db.prepare(
      `INSERT INTO agent_tokens(name, token_hash, scopes, created_at, expires_at) VALUES ('clock-bot', '${'a'.repeat(64)}', '["tasks:read","inbox:read"]', 1000, 2000)`,
    ).run().lastInsertRowid)
    const beforeExpiry = new SavedViewsService(sqliteSavedViews(exec, txSqlite(db)), sqliteViewQueryPort(exec), { now: () => new Date(1500) })
    const afterExpiry = new SavedViewsService(sqliteSavedViews(exec, txSqlite(db)), sqliteViewQueryPort(exec), { now: () => new Date(2500) })
    const taskAgView = await beforeExpiry.createView({ name: 'Task Agent', resourceKind: 'task', filter: { assignee: { kind: 'agent', id: agId } } })
    const inboxAgView = await beforeExpiry.createView({ name: 'Inbox Agent', resourceKind: 'inbox', filter: { space: { kind: 'agent', id: agId } } })
    assert.equal(taskAgView.issues.some((i) => i.code === 'inactive_agent'), false)
    assert.equal(inboxAgView.issues.some((i) => i.code === 'inactive_agent'), false)
    assert.equal((await afterExpiry.getView(taskAgView.id)).issues.some((i) => i.code === 'inactive_agent'), true)
    assert.equal((await afterExpiry.getView(inboxAgView.id)).issues.some((i) => i.code === 'inactive_agent'), true)
    const { ownerHandler } = await import('../../server/contexts/identity/interfaces/http/agent-route.js')
    const { IdentityUseCases } = await import('../../server/contexts/identity/application/identity-use-cases.js')
    const { SqliteIdentityRepository } = await import('../../server/contexts/identity/infrastructure/sqlite-identity-repository.js')
    const identity = new IdentityUseCases({ repo: new SqliteIdentityRepository(db), getDemoInfo: () => null })
    await identity.setupPassword('test-password-123', { ip: '127.0.0.1', ua: 'test' })
    const login = await identity.login('test-password-123', { ip: '127.0.0.1', ua: 'test' })
    assert.ok(login.token)
    const cookie = `pb_session=${login.token}`

    const app = new Hono()
    app.route('/api/views', createSavedViewsRoute(svc, ownerHandler(identity, () => null)))
    app.route('/api/dashboard', createDashboardLayoutRoute(svc, ownerHandler(identity, () => null)))

    // 未登录 401
    assert.equal((await app.request('/api/views')).status, 401)
    assert.equal((await app.request('/api/dashboard/layout')).status, 401)

    // Bearer / Agent Token 403
    assert.equal((await app.request('/api/views', { headers: { Authorization: 'Bearer pfa_fake_token' } })).status, 403)
    assert.equal((await app.request('/api/dashboard/layout', { headers: { Authorization: 'Bearer pb_fake_token' } })).status, 403)

    // 合法 owner Cookie 创建、查询、拒绝未知字段与 SQL 注入字段
    const badRes = await app.request('/api/views', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'bad', resourceKind: 'task', filter: { sql: 'SELECT * FROM notes' } }),
    })
    assert.equal(badRes.status, 400)

    const createRes = await app.request('/api/views', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'My View', resourceKind: 'task', filter: { priorities: ['high'] } }),
    })
    assert.equal(createRes.status, 201)
    const view = await createRes.json() as any
    assert.equal(view.name, 'My View')
    assert.equal(view.version, 1)

    // 409 版本冲突
    const conflictRes = await app.request(`/api/views/${view.id}`, {
      method: 'PATCH',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: 99, name: 'oops' }),
    })
    assert.equal(conflictRes.status, 409)

    // 布局保存与读取
    const layoutRes = await app.request('/api/dashboard/layout', {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: 1, widgets: [{ viewId: view.id, layoutOrder: 0, presentation: 'compact', limit: 5 }] }),
    })
    assert.equal(layoutRes.status, 200)
    const layout = await layoutRes.json() as any
    assert.equal(layout.version, 2)
    assert.equal(layout.widgets.length, 1)

    const delRes = await app.request(`/api/views/${view.id}?version=${view.version}`, {
      method: 'DELETE',
      headers: { Cookie: cookie },
    })
    assert.equal(delRes.status, 200)
    const layoutAfter = await (await app.request('/api/dashboard/layout', { headers: { Cookie: cookie } })).json() as any
    assert.equal(layoutAfter.widgets.length, 0)

    db.close()
    if (prev === undefined) delete process.env.PINBOARD_DATA
    else process.env.PINBOARD_DATA = prev
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
