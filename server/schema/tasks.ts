import type { DatabaseSync } from 'node:sqlite'

// 重建 v16 箱项以扩展转换类型。保留已删除记录占用过的 ID。
export const TASKS_SCHEMA = `
ALTER TABLE inbox_items RENAME TO previous_inbox;
DROP INDEX inbox_page;
DROP INDEX inbox_owner_page;
DROP INDEX inbox_duplicates;

CREATE TABLE inbox_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  source_type TEXT NOT NULL CHECK(source_type IN ('web','link','text','agent','api')),
  source_url TEXT,
  normalized_url TEXT,
  content_fingerprint TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('low','normal','high')),
  tags TEXT NOT NULL DEFAULT '[]' CHECK(json_type(tags)='array'),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','converted','dismissed')),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version > 0),
  space_key TEXT NOT NULL,
  created_by_kind TEXT NOT NULL CHECK(created_by_kind IN ('owner','agent')),
  created_by_id TEXT,
  created_by_name TEXT,
  target_kind TEXT,
  target_id INTEGER,
  origin_item_id INTEGER,
  captured_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  converted_at TEXT,
  dismissed_at TEXT,
  CHECK((created_by_kind='owner' AND space_key='owner') OR
        (created_by_kind='agent' AND created_by_id IS NOT NULL AND space_key='agent:' || created_by_id)),
  CHECK((status='converted' AND target_kind IS NOT NULL AND target_kind IN ('note','task') AND target_id IS NOT NULL AND converted_at IS NOT NULL)
     OR (status<>'converted' AND target_kind IS NULL AND target_id IS NULL AND converted_at IS NULL)),
  CHECK((status='dismissed') = (dismissed_at IS NOT NULL))
);
CREATE INDEX inbox_page ON inbox_items(space_key, status, captured_at DESC, id DESC);
CREATE INDEX inbox_owner_page ON inbox_items(status, captured_at DESC, id DESC);
CREATE INDEX inbox_duplicates ON inbox_items(space_key, content_fingerprint);

INSERT INTO inbox_items SELECT * FROM previous_inbox;
UPDATE sqlite_sequence SET seq=max(seq,coalesce((SELECT seq FROM sqlite_sequence WHERE name='previous_inbox'),0))
  WHERE name='inbox_items';
DROP TABLE previous_inbox;

CREATE TABLE tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL CHECK(length(trim(title)) > 0),
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'todo' CHECK(status IN ('todo','doing','in_review','done','cancelled')),
  priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('low','normal','high')),
  due_date TEXT,
  due_at TEXT,
  assignee_kind TEXT NOT NULL DEFAULT 'owner' CHECK(assignee_kind IN ('owner','agent')),
  assignee_id TEXT NOT NULL DEFAULT 'owner',
  assignee_name TEXT NOT NULL DEFAULT '',
  created_by_kind TEXT NOT NULL CHECK(created_by_kind IN ('owner','agent')),
  created_by_id TEXT NOT NULL,
  created_by_name TEXT NOT NULL DEFAULT '',
  source_kind TEXT,
  source_id INTEGER,
  project_id INTEGER,
  result_note_id INTEGER,
  delivery_summary TEXT,
  review_note TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK(version > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  submitted_at TEXT,
  completed_at TEXT,
  cancelled_at TEXT,
  CHECK(due_date IS NULL OR due_at IS NULL)
);
CREATE INDEX tasks_assigned ON tasks(assignee_kind,assignee_id,id DESC);
CREATE INDEX tasks_author ON tasks(created_by_kind,created_by_id,id DESC);
CREATE INDEX tasks_status ON tasks(status,id DESC);

CREATE TABLE task_dependencies (
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  depends_on_task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY(task_id,depends_on_task_id),
  CHECK(task_id <> depends_on_task_id)
);
CREATE INDEX task_dependents ON task_dependencies(depends_on_task_id);

CREATE TABLE task_activities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  actor_kind TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  action TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  task_version INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(task_id,task_version)
);
ALTER TABLE agent_audit ADD COLUMN task_status TEXT;
ALTER TABLE agent_audit ADD COLUMN task_result_note_id INTEGER;
`

// SQLite 归档是整库副本，空表首次插入前允许没有序列行。
export function verifyTaskSnapshot(db: DatabaseSync) {
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < 17) return
  db.prepare('SELECT task_id,depends_on_task_id FROM task_dependencies LIMIT 0').all()
  for (const table of ['tasks', 'task_activities']) {
    const max = db.prepare('SELECT MAX(id) AS id FROM ' + table).get()?.id
    const seq = db.prepare('SELECT seq FROM sqlite_sequence WHERE name=?').get(table)?.seq
    if (max != null && !(Number(seq) >= Number(max))) throw new Error('Invalid SQLite sequence for ' + table)
  }
}
