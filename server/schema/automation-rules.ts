export const AUTOMATION_SCHEMA = `
CREATE TABLE automation_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  version INTEGER NOT NULL CHECK(version > 0),
  spec TEXT NOT NULL,
  start_seq BIGINT NOT NULL,
  cursor_seq BIGINT NOT NULL CHECK(cursor_seq >= start_seq),
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE automation_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id BIGINT NOT NULL REFERENCES automation_rules(id),
  event_id BIGINT NOT NULL,
  rule_version INTEGER NOT NULL,
  snapshot TEXT NOT NULL,
  matched INTEGER NOT NULL CHECK(matched IN (0,1)),
  status TEXT NOT NULL CHECK(status IN ('skipped','pending','running','retrying','failed','succeeded','cancelled')),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  attempt INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  UNIQUE(rule_id,event_id)
);
CREATE INDEX automation_history ON automation_runs(rule_id,id DESC);
CREATE INDEX automation_status ON automation_runs(rule_id,status,id DESC);
CREATE TABLE automation_actions (
  run_id BIGINT NOT NULL REFERENCES automation_runs(id),
  action_id TEXT NOT NULL CHECK(action_id IN ('task','suggest','notify')),
  operation_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','running','retrying','failed','succeeded','cancelled')),
  attempt INTEGER NOT NULL DEFAULT 0,
  receipt_ref TEXT,
  retry_at TEXT,
  lease_until TEXT,
  started_at TEXT,
  error TEXT,
  history TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY(run_id, action_id)
);
CREATE INDEX automation_ready ON automation_actions(run_id, action_id) WHERE status IN ('pending','retrying','running');
CREATE INDEX automation_budget ON automation_actions(started_at);
`
