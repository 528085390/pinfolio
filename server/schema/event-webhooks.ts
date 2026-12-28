import type { DatabaseSync } from 'node:sqlite'

export const EVENT_WEBHOOKS_SCHEMA = `
CREATE TABLE backup_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_key TEXT NOT NULL UNIQUE CHECK (length(trim(run_key)) > 0),
  trigger TEXT NOT NULL CHECK (trigger IN ('scheduled','manual','cli')),
  status TEXT NOT NULL CHECK (status IN ('running','succeeded','failed')),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  error_summary TEXT NOT NULL DEFAULT '',
  archive_name TEXT NOT NULL DEFAULT '',
  event_emitted INTEGER NOT NULL DEFAULT 0 CHECK (event_emitted IN (0,1))
);
CREATE INDEX backup_runs_started ON backup_runs(started_at DESC, id DESC);

ALTER TABLE assets ADD COLUMN deadline_revision INTEGER NOT NULL DEFAULT 1 CHECK (deadline_revision > 0);

CREATE TABLE host_alert_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  host_id TEXT NOT NULL CHECK (length(trim(host_id)) > 0),
  metric TEXT NOT NULL CHECK (metric IN ('cpu_pct','mem_pct','disk_pct')),
  operator TEXT NOT NULL DEFAULT 'gte' CHECK (operator IN ('gte','gt')),
  threshold REAL NOT NULL CHECK (threshold >= 0 AND threshold <= 100),
  recover_threshold REAL NOT NULL CHECK (recover_threshold >= 0 AND recover_threshold <= 100 AND recover_threshold <= threshold),
  consecutive_samples INTEGER NOT NULL DEFAULT 1 CHECK (consecutive_samples >= 1 AND consecutive_samples <= 100),
  severity TEXT NOT NULL DEFAULT 'warning' CHECK (severity IN ('warning','critical')),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX host_alert_rules_lookup ON host_alert_rules(enabled, host_id, metric);

CREATE TABLE host_alert_episodes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id INTEGER NOT NULL REFERENCES host_alert_rules(id) ON DELETE CASCADE,
  host_id TEXT NOT NULL CHECK (length(trim(host_id)) > 0),
  status TEXT NOT NULL CHECK (status IN ('open','closed')),
  breach_streak INTEGER NOT NULL DEFAULT 0 CHECK (breach_streak >= 0),
  opened_at TEXT NOT NULL,
  closed_at TEXT,
  last_value REAL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX host_alert_episodes_one_open ON host_alert_episodes(rule_id, host_id) WHERE status = 'open';
CREATE INDEX host_alert_episodes_rule_host ON host_alert_episodes(rule_id, host_id, id DESC);

CREATE TABLE event_webhook_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  url TEXT NOT NULL CHECK (length(trim(url)) > 0),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
  sources_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(sources_json) = 'array'),
  types_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(types_json) = 'array'),
  severities_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(severities_json) = 'array'),
  include_resource_ref INTEGER NOT NULL DEFAULT 0 CHECK (include_resource_ref IN (0,1)),
  secret_enc TEXT NOT NULL CHECK (length(trim(secret_enc)) > 0),
  secret_fingerprint TEXT NOT NULL CHECK (length(trim(secret_fingerprint)) > 0),
  prev_secret_enc TEXT,
  prev_secret_expires_at TEXT,
  last_dispatched_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_dispatched_seq >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX event_webhook_subscriptions_enabled ON event_webhook_subscriptions(enabled, id ASC);

CREATE TABLE event_webhook_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subscription_id INTEGER NOT NULL REFERENCES event_webhook_subscriptions(id) ON DELETE CASCADE,
  event_id INTEGER NOT NULL REFERENCES domain_events(id) ON DELETE CASCADE,
  delivery_key TEXT NOT NULL UNIQUE CHECK (length(trim(delivery_key)) > 0),
  attempt_no INTEGER NOT NULL DEFAULT 0 CHECK (attempt_no >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 20),
  status TEXT NOT NULL CHECK (status IN ('pending','in_flight','succeeded','failed','cancelled')),
  next_attempt_at TEXT NOT NULL,
  leased_until TEXT,
  last_http_status INTEGER,
  last_error TEXT NOT NULL DEFAULT '',
  is_replay INTEGER NOT NULL DEFAULT 0 CHECK (is_replay IN (0,1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX event_webhook_deliveries_queue ON event_webhook_deliveries(status, next_attempt_at, id ASC);
CREATE INDEX event_webhook_deliveries_sub ON event_webhook_deliveries(subscription_id, id DESC);
CREATE INDEX event_webhook_deliveries_event ON event_webhook_deliveries(event_id, id DESC);
`

export function verifyEventWebhooksSnapshot(db: DatabaseSync) {
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < 20) return
  for (const table of [
    'backup_runs',
    'host_alert_rules',
    'host_alert_episodes',
    'event_webhook_subscriptions',
    'event_webhook_deliveries',
  ]) {
    const max = db.prepare('SELECT MAX(id) AS id FROM ' + table).get()?.id
    const seq = db.prepare('SELECT seq FROM sqlite_sequence WHERE name=?').get(table)?.seq
    if (max != null && !(Number(seq) >= Number(max))) throw new Error('Invalid SQLite sequence for ' + table)
  }
}
