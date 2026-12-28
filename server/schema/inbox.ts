// v15 的 agent_id 非空。重建审计表，保留已有身份、历史回执、索引和外键。
export const INBOX_SCHEMA = `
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
  CHECK((status='converted' AND target_kind IS NOT NULL AND target_kind='note' AND target_id IS NOT NULL AND converted_at IS NOT NULL)
     OR (status<>'converted' AND target_kind IS NULL AND target_id IS NULL AND converted_at IS NULL)),
  CHECK((status='dismissed') = (dismissed_at IS NOT NULL))
);
CREATE INDEX inbox_page ON inbox_items(space_key, status, captured_at DESC, id DESC);
CREATE INDEX inbox_owner_page ON inbox_items(status, captured_at DESC, id DESC);
CREATE INDEX inbox_duplicates ON inbox_items(space_key, content_fingerprint);

ALTER TABLE agent_audit RENAME TO old_agent_audit;
CREATE TABLE agent_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id INTEGER REFERENCES agent_tokens(id),
  action TEXT NOT NULL,
  resource_id INTEGER,
  occurred_at INTEGER NOT NULL,
  status INTEGER NOT NULL CHECK(status BETWEEN 100 AND 599),
  request_id TEXT NOT NULL,
  key_hash TEXT,
  input_hash TEXT,
  note_version INTEGER,
  note_updated_at TEXT,
  deduplicated INTEGER CHECK(deduplicated IN (0,1)),
  UNIQUE(agent_id, key_hash),
  CHECK((key_hash IS NULL AND input_hash IS NULL) OR
        (key_hash IS NOT NULL AND input_hash IS NOT NULL AND length(key_hash)=64 AND length(input_hash)=64
         AND resource_id IS NOT NULL AND note_version IS NOT NULL AND note_updated_at IS NOT NULL))
);
INSERT INTO agent_audit SELECT *, NULL FROM old_agent_audit;
DROP TABLE old_agent_audit;
CREATE INDEX agent_history ON agent_audit(agent_id, id DESC);
CREATE UNIQUE INDEX inbox_owner_keys ON agent_audit(key_hash) WHERE agent_id IS NULL;
`
