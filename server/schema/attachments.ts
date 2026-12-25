// 便签附件（2026-10-26 建表，2026-11-10 支持任意类型 + 对象存储，2026-12-25 多对多归属）。
// 正文里用标准 Markdown 引用：图片 `![](/api/attachments/<id>)`，其它文件 `[文件名](/api/attachments/<id>)`。
// 真身在本地 data/uploads/<id>.<ext> 或对象存储 <prefix><id>.<ext>；这张表只记元数据。
// 「谁在用这个附件」的唯一真相是便签正文 —— note_attachments 是正文引用的多对多索引，
// note_id 仅留作首次绑定的兼容缓存；清扫/永久删除前还会按 attachmentIdsIn 复核全部正文。
export const ATTACHMENTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS attachments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  note_id    INTEGER REFERENCES notes(id) ON DELETE SET NULL,
  kind       TEXT NOT NULL DEFAULT 'image',
  mime       TEXT NOT NULL,
  ext        TEXT NOT NULL,
  bytes      INTEGER NOT NULL,
  name       TEXT NOT NULL DEFAULT '',
  storage    TEXT NOT NULL DEFAULT 'local',
  object_key TEXT,
  sha256     TEXT,
  created_at TEXT NOT NULL,
  orphaned_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_attachments_note ON attachments(note_id);
CREATE INDEX IF NOT EXISTS idx_attachments_orphaned ON attachments(orphaned_at);

-- 一条便签可用多个附件，同一个附件也可被多条便签引用（复制粘贴正文）。
-- 最后一次解绑的时间记在 attachments.orphaned_at，满 7 天才回收。
CREATE TABLE IF NOT EXISTS note_attachments (
  note_id       INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  attachment_id INTEGER NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
  created_at    TEXT NOT NULL,
  PRIMARY KEY (note_id, attachment_id)
);
CREATE INDEX IF NOT EXISTS idx_note_attachments_att ON note_attachments(attachment_id);
`
