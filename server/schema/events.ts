import type { DatabaseSync } from 'node:sqlite'

export const EVENTS_SCHEMA = `
CREATE TABLE event_publish_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  retention_floor_seq INTEGER NOT NULL DEFAULT 0 CHECK (retention_floor_seq >= 0)
);
INSERT INTO event_publish_state (id, last_seq, retention_floor_seq)
VALUES (1, 0, 0)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE domain_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  publish_seq INTEGER NOT NULL UNIQUE CHECK (publish_seq > 0),
  type TEXT NOT NULL CHECK (length(trim(type)) > 0),
  source TEXT NOT NULL CHECK (length(trim(source)) > 0),
  source_key TEXT NOT NULL UNIQUE CHECK (length(trim(source_key)) > 0),
  resource_kind TEXT NOT NULL CHECK (length(trim(resource_kind)) > 0),
  resource_id TEXT NOT NULL CHECK (length(trim(resource_id)) > 0),
  occurred_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('info','warning','critical')),
  schema_version INTEGER NOT NULL DEFAULT 1 CHECK (schema_version > 0),
  summary TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(payload_json) = 'object')
);
CREATE INDEX domain_events_browse ON domain_events(source, type, recorded_at DESC, id DESC);
CREATE INDEX domain_events_recorded ON domain_events(recorded_at DESC, id DESC);
CREATE INDEX domain_events_resource ON domain_events(resource_kind, resource_id);

CREATE TABLE event_handlings (
  event_id INTEGER PRIMARY KEY REFERENCES domain_events(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','acknowledged','resolved')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by_actor TEXT NOT NULL DEFAULT 'system',
  reason TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE TABLE event_task_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id INTEGER NOT NULL REFERENCES domain_events(id) ON DELETE CASCADE,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  dedup_key TEXT NOT NULL UNIQUE CHECK (length(trim(dedup_key)) > 0),
  created_by_actor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(event_id, task_id)
);
CREATE INDEX event_task_links_task ON event_task_links(task_id, id DESC);

CREATE TABLE event_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_type TEXT NOT NULL CHECK (owner_type IN ('agent','owner')),
  agent_id INTEGER REFERENCES agent_tokens(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  sources_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(sources_json) = 'array'),
  types_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(types_json) = 'array'),
  severities_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(severities_json) = 'array'),
  filter_version INTEGER NOT NULL DEFAULT 1 CHECK (filter_version > 0),
  authz_version INTEGER NOT NULL DEFAULT 1 CHECK (authz_version > 0),
  start_mode TEXT NOT NULL DEFAULT 'now' CHECK (start_mode IN ('now','earliest','from_seq')),
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK((owner_type = 'owner' AND agent_id IS NULL) OR (owner_type = 'agent' AND agent_id IS NOT NULL))
);
CREATE INDEX event_subscriptions_agent ON event_subscriptions(agent_id, active, id DESC);

CREATE TABLE event_checkpoints (
  subscription_id INTEGER PRIMARY KEY REFERENCES event_subscriptions(id) ON DELETE CASCADE,
  acked_seq INTEGER NOT NULL DEFAULT 0 CHECK (acked_seq >= 0),
  delivered_seq INTEGER NOT NULL DEFAULT 0 CHECK (delivered_seq >= 0),
  filter_version INTEGER NOT NULL DEFAULT 1 CHECK (filter_version > 0),
  authz_version INTEGER NOT NULL DEFAULT 1 CHECK (authz_version > 0),
  updated_at TEXT NOT NULL
);

ALTER TABLE tasks ADD COLUMN deadline_revision INTEGER NOT NULL DEFAULT 1 CHECK (deadline_revision > 0);
ALTER TABLE agent_tokens ADD COLUMN authz_version INTEGER NOT NULL DEFAULT 1 CHECK (authz_version > 0);
`

export function verifyEventSnapshot(db: DatabaseSync) {
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < 19) return
  const state = db.prepare('SELECT id, last_seq, retention_floor_seq FROM event_publish_state WHERE id = 1').get()
  if (!state) throw new Error('Missing event_publish_state row')
  for (const table of ['domain_events', 'event_task_links', 'event_subscriptions']) {
    const max = db.prepare('SELECT MAX(id) AS id FROM ' + table).get()?.id
    const seq = db.prepare('SELECT seq FROM sqlite_sequence WHERE name=?').get(table)?.seq
    if (max != null && !(Number(seq) >= Number(max))) throw new Error('Invalid SQLite sequence for ' + table)
  }
}
