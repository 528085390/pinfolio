export const NOTIFICATION_SCHEMA = `
CREATE TABLE notification_channels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('webhook','email')),
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
  events TEXT NOT NULL,
  target TEXT NOT NULL,
  gap INTEGER NOT NULL CHECK (gap BETWEEN 0 AND 86400),
  retries INTEGER NOT NULL CHECK (retries BETWEEN 0 AND 5),
  timeout INTEGER NOT NULL CHECK (timeout BETWEEN 1 AND 30)
);
CREATE TABLE notification_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id BIGINT NOT NULL REFERENCES notification_channels(id) ON DELETE CASCADE,
  event TEXT NOT NULL CHECK (event IN ('down','missing','recovered','reported','test')),
  monitor_id BIGINT,
  dedup TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','sent','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  due BIGINT NOT NULL DEFAULT 0,
  started BIGINT,
  last_error TEXT,
  UNIQUE(channel_id,dedup)
);
CREATE INDEX notification_queue ON notification_deliveries(channel_id,id) WHERE status IN ('pending','sending');
CREATE INDEX notification_recent ON notification_deliveries(channel_id,started);

CREATE TRIGGER notification_open AFTER INSERT ON incidents WHEN NEW.ended_at IS NULL
BEGIN
  INSERT INTO notification_deliveries(channel_id,event,monitor_id,dedup)
    SELECT id, NEW.kind, NEW.monitor_id, NEW.id || ':' || NEW.kind FROM notification_channels
    WHERE enabled=1 AND events LIKE '%,' || NEW.kind || ',%'
    ON CONFLICT(channel_id,dedup) DO NOTHING;
END;
CREATE TRIGGER notification_close AFTER UPDATE OF ended_at ON incidents WHEN OLD.ended_at IS NULL AND NEW.end_reason IN ('recovered','reported')
BEGIN
  INSERT INTO notification_deliveries(channel_id,event,monitor_id,dedup)
    SELECT id, NEW.end_reason, NEW.monitor_id, NEW.id || ':' || NEW.end_reason FROM notification_channels
    WHERE enabled=1 AND events LIKE '%,' || NEW.end_reason || ',%'
    ON CONFLICT(channel_id,dedup) DO NOTHING;
END;
`
