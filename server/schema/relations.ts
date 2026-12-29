import type { DatabaseSync } from 'node:sqlite'

export const RELATIONS_SCHEMA = `
CREATE TABLE resource_relations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_kind TEXT NOT NULL CHECK(from_kind IN ('note','task','asset','service','host','monitor','project','event','inbox')),
  from_id TEXT NOT NULL CHECK(length(trim(from_id)) BETWEEN 1 AND 200),
  to_kind TEXT NOT NULL CHECK(to_kind IN ('note','task','asset','service','host','monitor','project','event','inbox')),
  to_id TEXT NOT NULL CHECK(length(trim(to_id)) BETWEEN 1 AND 200),
  relation_type TEXT NOT NULL CHECK(relation_type IN ('related','references','documents')),
  origin TEXT NOT NULL DEFAULT 'manual' CHECK(origin='manual'),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version>0),
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT 'owner' CHECK(created_by='owner'),
  invalid_from INTEGER NOT NULL DEFAULT 0 CHECK(invalid_from IN (0,1)),
  invalid_to INTEGER NOT NULL DEFAULT 0 CHECK(invalid_to IN (0,1)),
  CHECK(from_kind <> to_kind OR from_id <> to_id),
  CHECK(relation_type <> 'related' OR (from_kind,from_id) < (to_kind,to_id)),
  UNIQUE(from_kind,from_id,to_kind,to_id,relation_type,origin)
);
CREATE INDEX relations_reverse ON resource_relations(to_kind,to_id,from_kind,from_id);
CREATE TABLE relation_receipts (
  key_hash TEXT PRIMARY KEY NOT NULL,
  input_hash TEXT NOT NULL,
  result TEXT NOT NULL
);
CREATE INDEX tasks_relation_source ON tasks(source_kind,source_id);
CREATE INDEX tasks_relation_result ON tasks(result_note_id);
`

export function verifyRelationSnapshot(db: DatabaseSync) {
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < 21) return
  db.prepare('SELECT key_hash,input_hash,result FROM relation_receipts LIMIT 0').all()
  const max = db.prepare('SELECT MAX(id) AS id FROM resource_relations').get()?.id
  const seq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name='resource_relations'").get()?.seq
  if (max != null && !(Number(seq) >= Number(max))) throw new Error('Invalid relation sequence')
}
