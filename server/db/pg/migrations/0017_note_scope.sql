-- 0017：便签项目资料作用域（Issue #39）。
-- 只追加 notes.scope 列与索引，不修改 0001–0016 既有表结构与约束。
-- scope 仅影响默认便签首页展示，与 archived 生命周期及 Agent ACL 彻底分离。
ALTER TABLE notes ADD COLUMN scope TEXT NOT NULL DEFAULT 'normal' CHECK (scope IN ('normal', 'project_only'));
CREATE INDEX idx_notes_scope_archived ON notes(archived, scope, pinned DESC, done ASC, created_at DESC, id DESC);
