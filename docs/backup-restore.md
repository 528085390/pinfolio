# Backup and restore

English overview · [Canonical guide in Chinese](backup-restore.zh.md) · [Documentation index](README.md)

Standard archives now include a valid service ledger (`data/services.json`) when present; inspect the manifest before restoring into a clean directory, keep the matching key and object store separately, and check older archives for missing ledger warnings. Follow the [recovery procedure](backup-restore.zh.md#恢复) and verify the restored data before switching instances.

For **PostgreSQL 17** (`0.6.0` / R4-A), logical snapshots (`pg-snapshot.json`) are exported inside a single `REPEATABLE READ READ ONLY` transaction without requiring external `pg_dump` binaries, packaged with compatible `data/services.json` and `data/metrics.json` ledgers, local `uploads/`, and `.manifest.json` SHA-256 verification. Production WAL archiving (`archive_timeout = 900` for RPO ≤ 15 min) and PITR recovery templates live under `deploy/pg17/`.

Incident history and per-monitor cursors are included in SQLite backups and PostgreSQL logical snapshots. Archives declaring 0003 must contain both tables before restore may truncate any target data. Legacy snapshots start at the highest restored heartbeat ID per monitor. Check note links and open incidents after restore.
