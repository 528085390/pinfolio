// v22：智能收件箱（Issue #28，预留 v21 给并行会话 #27）。
// 只追加两张新表：inbox_attachments（staging/committed 附件语义）与 inbox_enrichments（独立建议生命周期）。
// 不修改 v1–v20 既有表结构与约束。
export const INBOX_ENRICHMENT_SCHEMA = `
CREATE TABLE inbox_attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL REFERENCES inbox_items(id) ON DELETE CASCADE,
  attachment_id INTEGER NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'source' CHECK(role IN ('source','image','document')),
  state TEXT NOT NULL DEFAULT 'staging' CHECK(state IN ('staging','committed','removed')),
  name TEXT NOT NULL DEFAULT '',
  mime TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'file',
  bytes INTEGER NOT NULL DEFAULT 0 CHECK(bytes >= 0),
  sha256 TEXT,
  extracted_text TEXT,
  extract_status TEXT NOT NULL DEFAULT 'none' CHECK(extract_status IN ('none','succeeded','needs_review','unsupported','failed')),
  created_at TEXT NOT NULL,
  committed_at TEXT,
  UNIQUE(item_id, attachment_id),
  CHECK((state='committed' AND committed_at IS NOT NULL) OR (state<>'committed' AND committed_at IS NULL))
);
CREATE INDEX idx_inbox_attachments_item ON inbox_attachments(item_id, id ASC);
CREATE INDEX idx_inbox_attachments_att ON inbox_attachments(attachment_id);

CREATE TABLE inbox_enrichments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL REFERENCES inbox_items(id) ON DELETE CASCADE,
  input_version INTEGER NOT NULL CHECK(input_version > 0),
  content_hash TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('rules','external','llm')),
  provider_fingerprint TEXT NOT NULL DEFAULT 'local-rules-v1',
  status TEXT NOT NULL CHECK(status IN ('not_requested','queued','running','succeeded','failed','cancelled','stale')),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version > 0),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
  result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
  applied_json TEXT CHECK(applied_json IS NULL OR json_valid(applied_json)),
  error_code TEXT,
  idempotency_key_hash TEXT,
  idempotency_input_hash TEXT,
  batch_id TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  updated_at TEXT NOT NULL,
  CHECK((idempotency_key_hash IS NULL AND idempotency_input_hash IS NULL) OR
        (idempotency_key_hash IS NOT NULL AND idempotency_input_hash IS NOT NULL
         AND length(idempotency_key_hash)=64 AND length(idempotency_input_hash)=64))
);
CREATE INDEX idx_inbox_enrichments_item ON inbox_enrichments(item_id, id DESC);
CREATE INDEX idx_inbox_enrichments_status ON inbox_enrichments(status, id ASC);
CREATE INDEX idx_inbox_enrichments_batch ON inbox_enrichments(batch_id, id ASC);
CREATE UNIQUE INDEX idx_inbox_enrichments_key ON inbox_enrichments(idempotency_key_hash) WHERE idempotency_key_hash IS NOT NULL;
`
