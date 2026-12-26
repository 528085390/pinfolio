// 原生多协议观测台表结构（monitors 与 heartbeats）
// 2026-11-08 原生多协议探针引擎全面内化后引入；2026-11-09 纳入 migrations v4 演进管线。
export const MONITOR_SCHEMA = `
CREATE TABLE IF NOT EXISTS monitors (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  name                 TEXT NOT NULL,
  type                 TEXT NOT NULL,
  group_name           TEXT NOT NULL DEFAULT '',
  active               INTEGER NOT NULL DEFAULT 1,
  interval             INTEGER NOT NULL DEFAULT 60,
  timeout              INTEGER NOT NULL DEFAULT 20,
  maxretries           INTEGER NOT NULL DEFAULT 1,
  retry_interval       INTEGER NOT NULL DEFAULT 5,
  show_msg             INTEGER NOT NULL DEFAULT 0,
  url                  TEXT,
  keyword              TEXT,
  invert_keyword       INTEGER NOT NULL DEFAULT 0,
  accepted_statuscodes TEXT NOT NULL DEFAULT '200-299',
  hostname             TEXT,
  port                 INTEGER,
  ssh_username         TEXT,
  ssh_password         TEXT,
  ssh_private_key      TEXT,
  ssh_passphrase       TEXT,
  ssh_auth_method      TEXT DEFAULT 'privateKey',
  ssh_command          TEXT,
  push_token           TEXT,
  outbound_mode        TEXT,
  policy_json          TEXT,
  description          TEXT NOT NULL DEFAULT '',
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS heartbeats (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  monitor_id  INTEGER NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
  status      INTEGER NOT NULL,
  ping        INTEGER,
  msg         TEXT NOT NULL DEFAULT '',
  time        TEXT NOT NULL,
  duration    INTEGER NOT NULL DEFAULT 0,
  down_count  INTEGER NOT NULL DEFAULT 0,
  outbound_mode    TEXT,
  outbound_result  TEXT,
  outbound_version TEXT
);

CREATE INDEX IF NOT EXISTS idx_heartbeats_monitor_time ON heartbeats(monitor_id, time DESC);
CREATE INDEX IF NOT EXISTS idx_heartbeats_time ON heartbeats(time DESC);
`

// 单独交给 v12，避免改变旧迁移中 MONITOR_SCHEMA 的含义。
export const PUSH_WATCH_SCHEMA = `
CREATE TABLE IF NOT EXISTS push_watch (
  monitor_id INTEGER PRIMARY KEY REFERENCES monitors(id) ON DELETE CASCADE,
  grace_s INTEGER NOT NULL DEFAULT 60 CHECK (grace_s >= 0 AND grace_s <= 86400),
  armed_at TEXT NOT NULL,
  last_received_at TEXT,
  missing_since TEXT,
  notified_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_push_watch_missing
  ON push_watch (missing_since) WHERE missing_since IS NOT NULL;
`
