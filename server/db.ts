import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { verifyEventSnapshot } from './schema/events.js'
import { verifyRelationSnapshot } from './schema/relations.js'
import { verifyEventWebhooksSnapshot } from './schema/event-webhooks.js'
import { verifyProjectSnapshot } from './schema/projects.js'
import { verifyTaskSnapshot } from './schema/tasks.js'
import { verifyQueueSnapshot } from './schema/queue-attempts.js'
import { verifyInboxUploadIntentsSnapshot } from './schema/inbox-upload-intents.js'
import { migrate } from './migrations.js'
import { DATA_DIR, DB_PATH, ROOT } from './shared/infrastructure/paths.js'
import { nowIso } from './shared/infrastructure/time.js'
import { extractTags, PRESET_TAGS, TAG_COLORS, tagColor } from './tags.js'

// 纯函数与无副作用路径/时间工具已拆离，这里继续 re-export 保持既有 `from '../db.js'` 调用点向后兼容。
export { extractTags, PRESET_TAGS, TAG_COLORS, tagColor }
export { DATA_DIR, DB_PATH, ROOT, nowIso }

mkdirSync(DATA_DIR, { recursive: true })

export const db = new DatabaseSync(DB_PATH)
db.exec('PRAGMA journal_mode = WAL')
db.exec('PRAGMA foreign_keys = ON')
db.exec('PRAGMA busy_timeout = 5000')
db.exec('PRAGMA synchronous = NORMAL')
db.exec('PRAGMA cache_size = -20000')
db.exec('PRAGMA temp_store = MEMORY')

// 表结构演进走有序迁移（server/migrations.ts）：每步一个事务，只追加、不改旧步。
migrate(db, undefined, { dataDir: DATA_DIR })
verifyTaskSnapshot(db)
verifyProjectSnapshot(db)
verifyEventSnapshot(db)
verifyEventWebhooksSnapshot(db)
verifyRelationSnapshot(db)
verifyQueueSnapshot(db)
verifyInboxUploadIntentsSnapshot(db)

export function all<T = any>(sql: string, ...params: any[]): T[] {
  return db.prepare(sql).all(...params) as T[]
}
export function get<T = any>(sql: string, ...params: any[]): T | undefined {
  return db.prepare(sql).get(...params) as T | undefined
}
export function run(sql: string, ...params: any[]) {
  const r = db.prepare(sql).run(...params)
  return { changes: Number(r.changes), id: Number(r.lastInsertRowid) }
}

/** 同步写事务：正文、标签与附件关联一起提交，失败整段回滚（不要嵌套调用） */
export function withTransaction<T>(fn: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const out = fn()
    db.exec('COMMIT')
    return out
  } catch (err) {
    try { db.exec('ROLLBACK') } catch { /* 事务可能已自动回滚 */ }
    throw err
  }
}

export function upsertTag(name: string) {
  run('INSERT INTO tags (name, color) VALUES (?, ?) ON CONFLICT(name) DO NOTHING', name, tagColor(name))
  return get<{ id: number }>('SELECT id FROM tags WHERE name = ?', name)!.id
}

export function syncNoteTags(noteId: number, content: string) {
  run('DELETE FROM note_tags WHERE note_id = ?', noteId)
  for (const name of extractTags(content)) {
    const tagId = upsertTag(name)
    run('INSERT OR IGNORE INTO note_tags (note_id, tag_id) VALUES (?, ?)', noteId, tagId)
  }
}

export function setAssetTags(assetId: number, names: string[]) {
  run('DELETE FROM asset_tags WHERE asset_id = ?', assetId)
  for (const raw of names) {
    const name = String(raw).trim().replace(/^#/, '')
    if (!name) continue
    const tagId = upsertTag(name)
    run('INSERT OR IGNORE INTO asset_tags (asset_id, tag_id) VALUES (?, ?)', assetId, tagId)
  }
}

export function toBool(v: any) {
  return v === true || v === 1 || v === '1' ? 1 : 0
}

// 老库补列与预设标签都在 migrations.ts 的 v1 里（本文件只负责开库）。
