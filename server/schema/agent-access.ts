export const AGENT_ACCESS_SCHEMA = `
ALTER TABLE notes ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK(version > 0);

CREATE TABLE agent_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 80),
  description TEXT NOT NULL DEFAULT '',
  token_hash TEXT NOT NULL UNIQUE CHECK(length(token_hash) = 64),
  scopes TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK(expires_at > created_at),
  revoked_at INTEGER,
  last_used_at INTEGER
);

-- 成功写入的审计行同时保存去重凭据。资源删除后仍保留原 ID 和版本。
CREATE TABLE agent_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id INTEGER NOT NULL REFERENCES agent_tokens(id),
  action TEXT NOT NULL,
  resource_id INTEGER,
  occurred_at INTEGER NOT NULL,
  status INTEGER NOT NULL CHECK(status BETWEEN 100 AND 599),
  request_id TEXT NOT NULL,
  key_hash TEXT,
  input_hash TEXT,
  note_version INTEGER,
  note_updated_at TEXT,
  UNIQUE(agent_id, key_hash),
  CHECK((key_hash IS NULL AND input_hash IS NULL) OR
        (key_hash IS NOT NULL AND input_hash IS NOT NULL AND length(key_hash)=64 AND length(input_hash)=64
         AND resource_id IS NOT NULL AND note_version IS NOT NULL AND note_updated_at IS NOT NULL))
);
CREATE INDEX agent_history ON agent_audit(agent_id, id DESC);

CREATE TRIGGER note_version AFTER UPDATE ON notes WHEN NEW.version = OLD.version
BEGIN
  UPDATE notes SET version = OLD.version + 1 WHERE id = NEW.id;
END;
`
