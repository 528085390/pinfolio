import type { DatabaseSync } from 'node:sqlite'

// v26：收件箱附件上传意图（Issue #32）。
// 只追加 inbox_upload_intents 表，记录尚未完成/失败/取消的附件上传意图，
// 防止跨客户端/跨标签页在附件尚未入库前提前转换或忽略箱项。
// 不修改 v1–v25 既有表结构与约束。
export const INBOX_UPLOAD_INTENTS_SCHEMA = `
CREATE TABLE inbox_upload_intents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL REFERENCES inbox_items(id) ON DELETE CASCADE,
  client_intent_key TEXT NOT NULL CHECK(length(trim(client_intent_key)) BETWEEN 1 AND 128),
  file_name TEXT NOT NULL DEFAULT '',
  expected_bytes INTEGER NOT NULL DEFAULT 0 CHECK(expected_bytes >= 0),
  mime TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','completed','failed','cancelled')),
  attachment_id INTEGER REFERENCES attachments(id) ON DELETE SET NULL,
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE(item_id, client_intent_key),
  CHECK((state='pending' AND finished_at IS NULL) OR (state<>'pending' AND finished_at IS NOT NULL))
);
CREATE INDEX idx_inbox_upload_intents_item_state ON inbox_upload_intents(item_id, state, id ASC);
`

export function verifyInboxUploadIntentsSnapshot(db: DatabaseSync) {
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < 26) return
  db.prepare('SELECT id, item_id, client_intent_key, state FROM inbox_upload_intents LIMIT 0').all()
  const max = db.prepare('SELECT MAX(id) AS id FROM inbox_upload_intents').get()?.id
  const seq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name='inbox_upload_intents'").get()?.seq
  if (max != null && !(Number(seq) >= Number(max))) {
    throw new Error('Invalid SQLite sequence for inbox_upload_intents')
  }
}
