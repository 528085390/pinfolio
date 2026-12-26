CREATE TABLE IF NOT EXISTS push_watch (
  monitor_id BIGINT PRIMARY KEY REFERENCES monitors(id) ON DELETE CASCADE,
  grace_s INTEGER NOT NULL DEFAULT 60 CHECK (grace_s >= 0 AND grace_s <= 86400),
  armed_at TIMESTAMPTZ NOT NULL,
  last_received_at TIMESTAMPTZ,
  missing_since TIMESTAMPTZ,
  notified_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_push_watch_missing
  ON push_watch (missing_since) WHERE missing_since IS NOT NULL;
