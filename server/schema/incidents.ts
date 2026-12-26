export const INCIDENT_SCHEMA = `
CREATE TABLE IF NOT EXISTS incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  monitor_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('down', 'missing')),
  opened_at TEXT NOT NULL,
  last_at TEXT NOT NULL,
  occurrences INTEGER NOT NULL DEFAULT 1 CHECK (occurrences > 0),
  ended_at TEXT,
  end_reason TEXT CHECK (end_reason IN ('recovered', 'reported', 'maintenance', 'paused', 'deleted', 'reconfigured')),
  note_id INTEGER UNIQUE REFERENCES notes(id) ON DELETE SET NULL,
  CHECK ((ended_at IS NULL) = (end_reason IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_incidents_open ON incidents(monitor_id, kind) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_incidents_monitor ON incidents(monitor_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_incidents_pending ON incidents(id DESC) WHERE ended_at IS NULL;

CREATE TABLE IF NOT EXISTS incident_cursor (
  monitor_id INTEGER PRIMARY KEY REFERENCES monitors(id) ON DELETE CASCADE,
  heartbeat_id INTEGER NOT NULL CHECK (heartbeat_id >= 0)
);
CREATE INDEX IF NOT EXISTS idx_heartbeats_monitor_id ON heartbeats(monitor_id, id);

INSERT INTO incident_cursor(monitor_id, heartbeat_id)
SELECT monitor_id, MAX(id) FROM heartbeats GROUP BY monitor_id
ON CONFLICT (monitor_id) DO NOTHING;
`
