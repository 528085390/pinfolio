import type { DatabaseSync } from 'node:sqlite'

// v25：Agent 持久工作队列（Issue #31，预留 v23 给 #29、v24 给 #30）。
// 只追加 tasks 队列配置列、queue_attempts 租约尝试历史表与 queue_receipts 幂等回执表。
// 不修改 v1–v22 既有表结构与约束；所有新列默认关闭自动领取，兼容既有手动与 Agent 任务。
export const QUEUE_ATTEMPTS_SCHEMA = `
ALTER TABLE tasks ADD COLUMN queue_enabled INTEGER NOT NULL DEFAULT 0 CHECK(queue_enabled IN (0,1));
ALTER TABLE tasks ADD COLUMN queue_policy TEXT NOT NULL DEFAULT 'manual_only' CHECK(queue_policy IN ('manual_only','safe_readonly','idempotent'));
ALTER TABLE tasks ADD COLUMN queue_max_attempts INTEGER NOT NULL DEFAULT 1 CHECK(queue_max_attempts BETWEEN 1 AND 20);
ALTER TABLE tasks ADD COLUMN queue_lease_ttl_s INTEGER NOT NULL DEFAULT 300 CHECK(queue_lease_ttl_s BETWEEN 30 AND 86400);
ALTER TABLE tasks ADD COLUMN queue_fencing_epoch INTEGER NOT NULL DEFAULT 0 CHECK(queue_fencing_epoch >= 0);
ALTER TABLE tasks ADD COLUMN queue_state TEXT NOT NULL DEFAULT 'idle' CHECK(queue_state IN ('idle','queued','leased','running','unknown','failed','submitted'));
ALTER TABLE tasks ADD COLUMN queue_auto_retry INTEGER NOT NULL DEFAULT 0 CHECK(queue_auto_retry IN (0,1));

CREATE INDEX idx_tasks_queue_available
  ON tasks(queue_enabled, status, assignee_id)
  WHERE queue_enabled = 1 AND status IN ('todo','doing');

CREATE TABLE queue_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  agent_id INTEGER NOT NULL REFERENCES agent_tokens(id),
  worker_id_opaque TEXT NOT NULL CHECK(length(trim(worker_id_opaque)) BETWEEN 1 AND 128),
  attempt_no INTEGER NOT NULL CHECK(attempt_no > 0),
  lease_id_hash TEXT NOT NULL CHECK(length(lease_id_hash) = 64),
  fencing_epoch INTEGER NOT NULL CHECK(fencing_epoch > 0),
  lease_until TEXT NOT NULL,
  last_heartbeat TEXT NOT NULL,
  checkpoint_ref TEXT CHECK(checkpoint_ref IS NULL OR length(checkpoint_ref) <= 256),
  external_run_id TEXT CHECK(external_run_id IS NULL OR length(external_run_id) <= 128),
  progress_summary TEXT NOT NULL DEFAULT '' CHECK(length(progress_summary) <= 2000),
  operation_id TEXT CHECK(operation_id IS NULL OR length(operation_id) <= 128),
  state TEXT NOT NULL CHECK(state IN ('leased','running','expired','failed','submitted','cancelled')),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version > 0),
  failure_code TEXT CHECK(failure_code IS NULL OR length(failure_code) <= 120),
  retry_class TEXT CHECK(retry_class IS NULL OR retry_class IN ('none','safe_readonly','idempotent','transient_unknown')),
  release_reason TEXT CHECK(release_reason IS NULL OR length(release_reason) <= 500),
  created_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE(task_id, attempt_no),
  UNIQUE(task_id, fencing_epoch),
  CHECK((state IN ('leased','running') AND finished_at IS NULL) OR (state NOT IN ('leased','running') AND finished_at IS NOT NULL))
);

CREATE UNIQUE INDEX idx_queue_attempts_active_task
  ON queue_attempts(task_id)
  WHERE state IN ('leased','running');

CREATE INDEX idx_queue_attempts_agent
  ON queue_attempts(agent_id, state, lease_until);

CREATE INDEX idx_queue_attempts_expiry
  ON queue_attempts(state, lease_until)
  WHERE state IN ('leased','running');

CREATE TABLE queue_receipts (
  agent_id INTEGER NOT NULL REFERENCES agent_tokens(id),
  key_hash TEXT NOT NULL CHECK(length(key_hash) = 64),
  input_hash TEXT NOT NULL CHECK(length(input_hash) = 64),
  action TEXT NOT NULL CHECK(length(action) BETWEEN 1 AND 64),
  resource_id INTEGER NOT NULL,
  attempt_id INTEGER NOT NULL REFERENCES queue_attempts(id) ON DELETE CASCADE,
  receipt_json TEXT NOT NULL CHECK(json_valid(receipt_json)),
  created_at TEXT NOT NULL,
  PRIMARY KEY(agent_id, key_hash)
);
`

export function verifyQueueSnapshot(db: DatabaseSync) {
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < 25) return
  db.prepare('SELECT id, task_id, fencing_epoch, lease_id_hash FROM queue_attempts LIMIT 0').all()
  db.prepare('SELECT agent_id, key_hash, attempt_id FROM queue_receipts LIMIT 0').all()
  const max = db.prepare('SELECT MAX(id) AS id FROM queue_attempts').get()?.id
  const seq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name='queue_attempts'").get()?.seq
  if (max != null && !(Number(seq) >= Number(max))) {
    throw new Error('Invalid SQLite sequence for queue_attempts')
  }
}
