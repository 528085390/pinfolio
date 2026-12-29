// v27：便签项目资料作用域（Issue #39）。
// scope 仅影响默认便签首页展示，与 archived 生命周期及 Agent ACL 彻底分离。
export const NOTE_SCOPE_INDEX_SQL =
  'CREATE INDEX IF NOT EXISTS idx_notes_scope_archived ON notes(archived, scope, pinned DESC, done ASC, created_at DESC, id DESC);'

export const NOTE_SCOPE_COLUMN_SQL =
  "ALTER TABLE notes ADD COLUMN scope TEXT NOT NULL DEFAULT 'normal' CHECK (scope IN ('normal', 'project_only'));"
