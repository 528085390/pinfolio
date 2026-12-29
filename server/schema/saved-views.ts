// v24：个人保存视图与自定义首页组件（Issue #30，预留 v23 给并行会话 #29）。
// 只追加两张新表：saved_views 与 dashboard_widgets。
// 不修改 v1–v22 既有表结构与约束。
export const SAVED_VIEWS_SCHEMA = `
CREATE TABLE saved_views (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 120),
  icon TEXT,
  resource_kind TEXT NOT NULL CHECK(resource_kind IN ('task','note','inbox','asset','monitor')),
  filter_schema_version INTEGER NOT NULL DEFAULT 1 CHECK(filter_schema_version = 1),
  filter_json TEXT NOT NULL CHECK(json_valid(filter_json)),
  sort_key TEXT NOT NULL CHECK(length(trim(sort_key)) BETWEEN 1 AND 40),
  pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0,1)),
  favorite INTEGER NOT NULL DEFAULT 0 CHECK(favorite IN (0,1)),
  position INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1 CHECK(version > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_saved_views_kind_order ON saved_views(resource_kind, pinned DESC, position ASC, id ASC);
CREATE INDEX idx_saved_views_fav_order ON saved_views(favorite DESC, pinned DESC, position ASC, id ASC);

CREATE TABLE dashboard_widgets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  view_id INTEGER NOT NULL UNIQUE REFERENCES saved_views(id) ON DELETE CASCADE,
  layout_order INTEGER NOT NULL DEFAULT 0,
  presentation TEXT NOT NULL DEFAULT 'list' CHECK(presentation IN ('compact','list')),
  item_limit INTEGER NOT NULL DEFAULT 5 CHECK(item_limit BETWEEN 1 AND 20),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_dashboard_widgets_order ON dashboard_widgets(layout_order ASC, id ASC);
`
