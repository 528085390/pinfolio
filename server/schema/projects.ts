import type { DatabaseSync } from 'node:sqlite'

export const PROJECTS_COLLAB_SCHEMA = `
CREATE TABLE projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL CHECK(length(trim(name)) > 0),
  description TEXT NOT NULL DEFAULT '',
  archived INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1 CHECK(version > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT
);
CREATE INDEX projects_active ON projects(archived, id DESC);

CREATE TABLE project_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('note','task','asset','service','host','monitor')),
  resource_id TEXT NOT NULL CHECK(length(trim(resource_id)) > 0),
  created_at TEXT NOT NULL,
  UNIQUE(project_id, kind, resource_id)
);
CREATE INDEX project_links_resource ON project_links(kind, resource_id);

CREATE TABLE task_progress_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  actor_kind TEXT NOT NULL CHECK(actor_kind IN ('owner','agent')),
  actor_id TEXT NOT NULL,
  actor_name TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL CHECK(length(trim(body)) > 0),
  reverted_by_id INTEGER,
  reverts_note_id INTEGER,
  task_version INTEGER NOT NULL CHECK(task_version > 0),
  request_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(task_id, task_version)
);
CREATE INDEX task_progress_notes_task ON task_progress_notes(task_id, id DESC);

CREATE TABLE agent_proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER,
  project_id INTEGER,
  actor_kind TEXT NOT NULL CHECK(actor_kind IN ('owner','agent')),
  actor_id TEXT NOT NULL,
  actor_name TEXT NOT NULL DEFAULT '',
  action_type TEXT NOT NULL CHECK(length(trim(action_type)) > 0),
  risk_level TEXT NOT NULL CHECK(risk_level IN ('low','medium','high')),
  summary TEXT NOT NULL CHECK(length(trim(summary)) > 0),
  evidence_refs TEXT NOT NULL DEFAULT '[]' CHECK(json_type(evidence_refs)='array'),
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','acknowledged','dismissed')),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX agent_proposals_status ON agent_proposals(status, id DESC);
CREATE INDEX agent_proposals_task ON agent_proposals(task_id, id DESC);
`

export function verifyProjectSnapshot(db: DatabaseSync) {
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < 18) return
  for (const table of ['projects', 'project_links', 'task_progress_notes', 'agent_proposals']) {
    const max = db.prepare('SELECT MAX(id) AS id FROM ' + table).get()?.id
    const seq = db.prepare('SELECT seq FROM sqlite_sequence WHERE name=?').get(table)?.seq
    if (max != null && !(Number(seq) >= Number(max))) throw new Error('Invalid SQLite sequence for ' + table)
  }
}
